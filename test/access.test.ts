import assert from 'node:assert/strict';
import { once } from 'node:events';
import { Agent, request, type OutgoingHttpHeaders } from 'node:http';
import test, { type TestContext } from 'node:test';
import { exportJWK, generateKeyPair, SignJWT, type JWTPayload } from 'jose';
import { authFromEnv } from '../src/access.ts';
import { startRunner } from '../src/runner.ts';
import { startStorage } from './backend.ts';
import { stageAssets } from './assets.ts';

const browser = {
  BROWSER_ISSUER: 'https://team.cloudflareaccess.com',
  BROWSER_AUDIENCE: 'owner-app',
  BROWSER_OWNER_EMAIL: 'owner@example.invalid',
  BROWSER_ORIGIN: 'https://app.example.invalid',
};
const storageToken = crypto.randomUUID();
const keys = await generateKeyPair('RS256');
const jwk = { ...await exportJWK(keys.publicKey), kid: 'test' };
const origin = browser.BROWSER_ORIGIN;
const assertion = 'cf-access-jwt-assertion';

function sign(overrides: JWTPayload = {}, key = keys.privateKey) {
  const now = Math.floor(Date.now() / 1000);
  return new SignJWT({
    iss: browser.BROWSER_ISSUER, aud: [browser.BROWSER_AUDIENCE], email: browser.BROWSER_OWNER_EMAIL,
    type: 'app', nbf: now - 1, exp: now + 60, jti: crypto.randomUUID(), ...overrides,
  }).setProtectedHeader({ alg: 'RS256', kid: jwk.kid }).sign(key);
}

async function setup(t: TestContext) {
  const db = await startStorage(':memory:', storageToken);
  const send = globalThis.fetch;
  t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
    if (url === db.url + '/v1/storage') return send(url, init);
    assert.equal(String(url), browser.BROWSER_ISSUER + '/cdn-cgi/access/certs');
    return Response.json({ keys: [jwk] });
  });
  const open = () => startRunner(db.url, storageToken, authFromEnv(browser));
  let app = await open();
  t.after(async () => { await app.close(); await db.close(); });
  function device() {
    const agent = new Agent({ keepAlive: true, maxSockets: 1 });
    t.after(() => agent.destroy());
    return async (path: string, headers: OutgoingHttpHeaders, body?: string) => {
      const req = request(app.url + path, {
        agent, method: body ? 'POST' : 'GET', headers: { host: 'app.example.invalid', ...headers },
      });
      req.end(body);
      const [res] = await once(req, 'response');
      let text = '';
      for await (const chunk of res) text += chunk;
      return { status: res.statusCode, text, reused: req.reusedSocket };
    };
  }
  device.restart = async () => {
    await app.close();
    app = await open();
  };
  return device;
}

async function workspaceClient(device: Awaited<ReturnType<typeof setup>>) {
  const send = device();
  const headers = { [assertion]: await sign(), origin };
  return async (input?: unknown, expected: number | 'raw' = 200) => {
    const command = input && typeof input === 'object' ? { commandId: crypto.randomUUID(), ...input } : input;
    const response = await send('/workspace', headers, JSON.stringify(command));
    if (expected === 'raw') return response;
    assert.equal(response.status, expected);
    return JSON.parse(response.text);
  };
}

const task = { id: crypto.randomUUID(), revision: 0, title: 'Plan', projectId: null, due: '', status: 'open' };
const project = {
  id: crypto.randomUUID(), revision: 0, title: 'Trip', description: '',
  reference: 'https://example.invalid/plan', status: 'paused', archived: false,
};

test('workspace rejects invalid commands, dates, references and dangling assignments without writing', async (t) => {
  const save = await workspaceClient(await setup(t));
  for (const input of [null, {}, { kind: 'task', record: null }, { kind: 'other', record: task },
    { kind: 'project', record: project, confirmOpen: '1' }, { kind: 'task', record: task, extra: true }]) {
    await save(input, 400);
  }
  for (const fields of [{ id: 'bad' }, { revision: 1 }, { revision: -1 }, { title: '  ' },
    { title: 'x'.repeat(101) }, { due: '2027-02-29' }, { due: 'today' }, { projectId: project.id },
    { status: 'active' }, { extra: true }]) {
    await save({ kind: 'task', record: { ...task, ...fields } }, 400);
  }
  for (const fields of [{ archived: 1 }, { status: 'open' }, { reference: 'javascript:alert(1)' },
    { reference: 'https://example.invalid/' + 'x'.repeat(500) }, { description: 'x'.repeat(1001) }]) {
    await save({ kind: 'project', record: { ...project, ...fields } }, 400);
  }
  assert.deepEqual(await save(), { tasks: [], projects: [] });
});

test('workspace stays readable after checkpoints and an over-capacity write', async (t) => {
  const device = await setup(t);
  const save = await workspaceClient(device);
  const projects = [];
  const record = { ...project, title: '\u0001'.repeat(100), description: '\u0001'.repeat(1000) };
  for (let i = 0; i < 80; i++) {
    const result = await save({ kind: 'project', record: { ...record, id: crypto.randomUUID() } }, 'raw');
    if (result.status === 400) break;
    assert.equal(result.status, 200);
    projects.push(JSON.parse(result.text));
  }
  assert.ok(projects.length > 70 && projects.length < 80);
  await device.restart();
  assert.deepEqual(await save(), { tasks: [], projects });
});

test('workspace warns on project completion and archive without moving or closing tasks', async (t) => {
  const device = await setup(t);
  const save = await workspaceClient(device);
  const other = await workspaceClient(device);
  const created = await save({ kind: 'project', record: project });
  assert.deepEqual(created, { ...project, revision: 1 });
  const open = await other({ kind: 'task', record: { ...task, projectId: created.id, due: '2028-02-29' } });
  const cancelled = await other({ kind: 'task', record: { ...task, id: crypto.randomUUID(), projectId: created.id, status: 'cancelled' } });
  const completed = await other({ kind: 'task', record: { ...task, id: crypto.randomUUID(), projectId: created.id, status: 'completed' } });
  const complete = { kind: 'project', record: { ...created, status: 'completed' } };
  assert.deepEqual(await save(complete, 409), { open: 1 });
  const extra = await other({ kind: 'task', record: { ...task, id: crypto.randomUUID(), projectId: created.id } });
  assert.deepEqual(await save({ ...complete, confirmOpen: 1 }, 409), { open: 2 });
  const done = await save({ ...complete, confirmOpen: 2 });
  assert.deepEqual(done, { ...complete.record, revision: 2 });
  assert.deepEqual((await other()).tasks, [open, cancelled, completed, extra]);
  assert.deepEqual(await other(complete, 409), { current: done });
  const moved = await other({ kind: 'task', record: { ...extra, projectId: null } });
  const archive = { kind: 'project', record: { ...done, archived: true } };
  assert.deepEqual(await save(archive, 409), { open: 1 });
  const archived = await save({ ...archive, confirmOpen: 1 });
  await device.restart();
  assert.deepEqual(await other(), { projects: [archived], tasks: [open, cancelled, completed, { ...extra, projectId: null, revision: 2 }] });
  const restored = await save({ kind: 'project', record: { ...archived, archived: false, status: 'active' } });
  assert.deepEqual(restored, { ...created, status: 'active', revision: 4 });
  assert.deepEqual((await other()).tasks, [open, cancelled, completed, moved]);
  const finished = await other({ kind: 'task', record: { ...moved, status: 'completed', completedAt: 'fake' } });
  assert.equal(new Date(finished.completedAt).toISOString(), finished.completedAt);
  const edited = await other({ kind: 'task', record: { ...finished, title: 'Edited', completedAt: null } });
  assert.equal(edited.completedAt, finished.completedAt);
  const cancelledAfterEdit = await other({ kind: 'task', record: { ...edited, status: 'cancelled' } });
  assert.equal(cancelledAfterEdit.completedAt, null);
});

test('an uncertain save replays its original result across restart without overwriting a later edit', async (t) => {
  const device = await setup(t);
  const save = await workspaceClient(device);
  const command = { commandId: crypto.randomUUID(), kind: 'task', record: { ...task, status: 'completed' } };
  const original = await save(command);
  const changed = await save({ kind: 'task', record: { ...original, title: 'Updated' } });
  await device.restart();
  assert.deepEqual(await save(command), original);
  await save({ ...command, record: changed }, 400);
  assert.deepEqual(await save(), { tasks: [changed], projects: [] });
});

test('workspace rejects duplicate creates and stale edits across devices and runner replacement', async (t) => {
  const device = await setup(t);
  const first = await workspaceClient(device);
  const second = await workspaceClient(device);
  const create = { kind: 'task', record: task };
  const saved = await first(create);
  assert.deepEqual(saved, { ...task, revision: 1, completedAt: null });
  assert.deepEqual(await second(create, 409), { current: saved });
  const results = await Promise.all([
    first({ kind: 'task', record: { ...saved, title: 'New' } }, 'raw'),
    second({ kind: 'task', record: { ...saved, status: 'cancelled' } }, 'raw'),
  ]);
  assert.deepEqual(results.map(result => result.status).sort(), [200, 409]);
  const winner = JSON.parse(results.find(result => result.status === 200).text);
  assert.deepEqual(winner, results[0].status === 200 ? { ...saved, title: 'New', revision: 2 }
    : { ...saved, status: 'cancelled', revision: 2 });
  assert.deepEqual(JSON.parse(results.find(result => result.status === 409).text), { current: winner });
  await device.restart();
  assert.deepEqual(await second(), { tasks: [winner], projects: [] });
});

test('only the signed owner can open the empty workspace and mutations require Origin', async (t) => {
  const send = (await setup(t))();
  const owner = { [assertion]: await sign() };
  assert.equal((await send('/workspace', {})).status, 401);
  assert.equal((await send('/workspace', { [assertion]: await sign({ email: 'other@example.invalid' }), origin }, '{}')).status, 401);
  assert.equal((await send('/workspace', owner, '{}')).status, 403);
  const read = await send('/workspace', owner);
  assert.equal(read.status, 200);
  assert.deepEqual(JSON.parse(read.text), { tasks: [], projects: [] });
});

test('only the signed owner can load the staged page and script', async (t) => {
  const send = (await setup(t))();
  await stageAssets(t);
  const owner = { [assertion]: await sign() };
  const other = { [assertion]: await sign({ email: 'other@example.invalid' }) };
  for (const [path, expected] of [
    ['/', '<script src="/assets/app.js"></script>'],
    ['/assets/app.js', '/* synthetic bundle */'],
  ]) {
    const result = await send(path, owner);
    assert.equal(result.status, 200);
    assert.equal(result.text, expected);
    assert.equal((await send(path, other)).status, 401);
    assert.equal((await send(path, {})).status, 401);
  }
});

test('two independently signed devices share one owner submission', async (t) => {
  const device = await setup(t);
  const write = await device()('/requests', { [assertion]: await sign(), origin }, '{"requestId":"shared"}');
  assert.equal(write.status, 200);
  assert.equal(JSON.parse(write.text).status, 'done');
  const read = await device()('/requests/shared', { [assertion]: await sign() });
  assert.equal(read.status, 200);
  assert.deepEqual(JSON.parse(read.text), JSON.parse(write.text));
});

test('even signed requests need the exact host and any supplied Origin; mutations always need Origin', async (t) => {
  const send = (await setup(t))();
  const headers = { [assertion]: await sign() };
  const foreign = origin + '.evil.invalid';
  for (const extra of [{ host: '127.0.0.1' }, { host: 'app.example.invalid:443' }, { origin: foreign }, { origin: 'null' }]) {
    assert.equal((await send('/requests/unknown', { ...headers, ...extra })).status, 403);
  }
  for (const extra of [{}, { origin: foreign }, { origin: 'null' }]) {
    assert.equal((await send('/requests', { ...headers, ...extra }, '{"requestId":"blocked"}')).status, 403);
  }
  assert.equal((await send('/requests/blocked', headers)).status, 404);
});

test('assets and APIs reject missing, forged, incomplete and non-owner identities', async (t) => {
  const send = (await setup(t))();
  const forged = await sign({}, (await generateKeyPair('RS256')).privateKey);
  for (const path of ['/', '/assets/app.js', '/requests/shared', '/v1/storage', '/events']) {
    const response = await send(path, {
      'cf-access-authenticated-user-email': browser.BROWSER_OWNER_EMAIL,
      authorization: `Bearer ${storageToken}`,
    });
    assert.equal(response.status, 401);
    assert.equal(response.text, '{}');
  }
  for (const token of [
    'invalid', forged, await sign({ iss: 'https://other.cloudflareaccess.com' }),
    await sign({ aud: ['other'] }), await sign({ email: 'other@example.invalid' }),
    await sign({ type: 'org' }), await sign({ exp: undefined }), await sign({ nbf: undefined }),
    await sign({ nbf: Math.floor(Date.now() / 1000) + 30 }),
  ]) {
    assert.equal((await send('/requests', { [assertion]: token, origin }, '{"requestId":"blocked"}')).status, 401);
  }
});

test('keep-alive rechecks expiry and loss of assertion after edge logout; reconnect needs fresh identity', async (t) => {
  const device = await setup(t);
  const send = device();
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  const headers = { [assertion]: await sign(), origin };
  assert.equal((await send('/requests', headers, '{"requestId":"existing"}')).status, 200);
  const path = '/requests/existing';
  const logout = await send(path, {});
  assert.equal(logout.reused, true);
  assert.equal(logout.status, 401);
  t.mock.timers.tick(60_000);
  const expired = await send(path, headers);
  assert.equal(expired.reused, true);
  assert.equal(expired.status, 401);
  const reconnect = device();
  assert.equal((await reconnect(path, headers)).status, 401);
  assert.equal((await reconnect(path, { [assertion]: await sign() })).status, 200);
});

test('invalid or mixed authentication fails before opening storage', async () => {
  await assert.rejects(startRunner('invalid', storageToken, authFromEnv({ API_TOKEN: '  ' })), /Bearer token required/);
  for (const settings of [
    {}, { API_TOKEN: storageToken }, { API_TOKEN: 'private', BROWSER_ORIGIN: '' },
    { ...browser, API_TOKEN: 'private' }, { ...browser, API_TOKEN: '' },
    ...Object.keys(browser).map((key) => ({ ...browser, [key]: undefined })),
    { ...browser, BROWSER_AUDIENCE: ' ' }, { ...browser, BROWSER_OWNER_EMAIL: '*' },
    { ...browser, BROWSER_ISSUER: 'http://team.cloudflareaccess.com' },
    { ...browser, BROWSER_ISSUER: 'https://team.cloudflareaccess.com.evil.invalid' },
    { ...browser, BROWSER_ISSUER: 'https://evil.invalid/path/team.cloudflareaccess.com' },
    { ...browser, BROWSER_ORIGIN: 'http://app.example.invalid' },
    { ...browser, BROWSER_ORIGIN: 'https://app.example.invalid/path' },
  ]) {
    await assert.rejects(async () => startRunner('invalid', storageToken, authFromEnv(settings)), /runner authentication/i);
  }
});
