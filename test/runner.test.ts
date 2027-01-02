import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { BACKGROUND_CONTEXT as context } from '@earendil-works/chord/context';
import { createModels } from '@earendil-works/pi-ai/models';
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from '@earendil-works/pi-ai/providers/faux';
import { createRegistry, defineExtension, defineSignal, defineTool, Harness, hook, ToolTask } from '@earendil-works/pi-durable';
import { bool, obj, str } from '@earendil-works/pi-schema';
import { startStorage } from './backend.ts';
import { connect } from '../src/remote.ts';
import { proxy } from './proxy.ts';
import { startRunner } from '../src/runner.ts';
import { changeDraft, dispatchTestDraft, proposeDraft, readDrafts, recoverTestDrafts, type Draft } from '../src/drafts.ts';

const storageToken = crypto.randomUUID();
const apiToken = crypto.randomUUID();
const auth = { mode: 'bearer', apiToken } as const;
const headers = { authorization: `Bearer ${apiToken}` };
const post = { method: 'POST', headers, body: JSON.stringify({ requestId: 'demo-1' }) };

async function draftSession(t: TestContext) {
  const db = await startStorage(':memory:', storageToken);
  let session: Harness | undefined;
  t.after(async () => { await session?.close(context); await db.close(); });
  return async () => {
    await session?.close(context);
    session = await Harness.open(await connect(db.url, storageToken, {}),
      { models: createModels(), registry: createRegistry() }, context);
    await recoverTestDrafts(session);
    return session;
  };
}

test('draft retries after reopen acknowledge the command without restoring old approval', async t => {
  const open = await draftSession(t);
  let session = await open();
  const id = crypto.randomUUID();
  await proposeDraft(session, 'owner', id, { title: 'Note', destination: 'Team', body: 'Hello' });
  const approve = { commandId: crypto.randomUUID(), draft: { id, revision: 1, action: 'approve' } };
  const approved = await changeDraft(session, 'owner', approve);
  session = await open();
  assert.deepEqual(await changeDraft(session, 'owner', approve), approved);
  await assert.rejects(changeDraft(session, 'owner', { ...approve, commandId: crypto.randomUUID() }), { status: 409 });
  const edit = { commandId: crypto.randomUUID(), draft: { id, revision: 2, action: 'edit', body: 'Changed' } };
  const edited = await changeDraft(session, 'owner', edit);
  session = await open();
  assert.deepEqual(await changeDraft(session, 'owner', edit), edited);
  assert.deepEqual(await changeDraft(session, 'owner', approve), edited);
  await assert.rejects(changeDraft(session, 'owner', { ...edit, draft: { ...edit.draft, body: 'Changed ' } }), { status: 400 });
  assert.deepEqual((await readDrafts(session, 'owner')).drafts, [edited]);
});

test('draft capacity rejects new proposals until the owner discards one', async t => {
  const open = await draftSession(t);
  const session = await open();
  const args = { title: 'a'.repeat(100), destination: 'b'.repeat(200), body: 'c'.repeat(3000) };
  const ids = Array.from({ length: 32 }, () => crypto.randomUUID());
  for (const id of ids) assert.ok(await proposeDraft(session, 'owner', id, args));
  assert.ok(await proposeDraft(session, 'owner', ids[0], args));
  assert.equal(await proposeDraft(session, 'owner', ids[0], { ...args, body: 'different' }), false);
  const next = crypto.randomUUID();
  assert.equal(await proposeDraft(session, 'owner', next, args), false);
  await changeDraft(session, 'owner', { commandId: crypto.randomUUID(), draft: { id: ids[1], revision: 1, action: 'discard' } });
  assert.ok(await proposeDraft(session, 'owner', next, args));
  const { drafts } = await readDrafts(await open(), 'owner');
  assert.deepEqual(drafts.map(draft => draft.id), [next, ...ids.slice(2).reverse(), ids[0]]);
});

test('only one exact approved test draft can reach the sink across restarts', async t => {
  const open = await draftSession(t);
  let session = await open();
  const owner = 'owner';
  const args = { title: 'Trip', destination: 'Team', body: 'Hello' };
  const id = crypto.randomUUID();
  const approve = { commandId: crypto.randomUUID(), draft: { id, revision: 1, action: 'approve' } };
  const received: Draft[] = [];
  const sink = async (draft: Draft) => { received.push(draft); return 'sent' as const; };
  await proposeDraft(session, owner, id, args, 'test');
  await assert.rejects(changeDraft(session, owner, approve), { status: 409 });
  await assert.rejects(changeDraft(session, 'other', approve, 'test'), { status: 409 });
  const original = await changeDraft(session, owner, approve, 'test');
  await changeDraft(session, owner, { commandId: crypto.randomUUID(), draft: { id, revision: 2, action: 'edit', body: 'Changed' } }, 'test');
  await changeDraft(session, owner, { commandId: crypto.randomUUID(), draft: { id, revision: 3, action: 'review' } }, 'test');
  const approved = await changeDraft(session, owner, { commandId: crypto.randomUUID(), draft: { id, revision: 4, action: 'approve' } }, 'test');
  session = await open();
  const manualId = crypto.randomUUID();
  await proposeDraft(session, owner, manualId, args);
  const manual = await changeDraft(session, owner, { commandId: crypto.randomUUID(), draft: { ...approve.draft, id: manualId } });
  for (const wrong of [manual, original, { ...approved, revision: 4 }, { ...approved, title: 'Other' },
    { ...approved, destination: 'Elsewhere' }, { ...approved, body: 'Hello' }, { ...approved, id: crypto.randomUUID() }]) {
    await assert.rejects(dispatchTestDraft(session, owner, wrong, sink), { status: 409 });
  }
  await assert.rejects(dispatchTestDraft(session, 'other', approved, sink), { status: 409 });
  assert.deepEqual(received, []);
  const dispatch = () => dispatchTestDraft(session, owner, approved, sink);
  const results = await Promise.allSettled([dispatch(), dispatch()]);
  assert.equal(results.filter(r => r.status === 'fulfilled').length, 1);
  session = await open();
  assert.equal((await readDrafts(session, owner, 'test')).drafts[0].status, 'sent');
  await assert.rejects(dispatch(), { status: 409 });
  assert.deepEqual(received, [approved]);
  assert.deepEqual((await readDrafts(session, owner)).drafts, [manual]);
});

test('draft delivery stops on rejection, lost response, or restart after acceptance', async t => {
  const open = await draftSession(t);
  let session = await open();
  const owner = 'owner';
  for (const mode of ['rejected', 'lost', 'interrupted']) {
    const id = crypto.randomUUID();
    await proposeDraft(session, owner, id, { title: 'Note', destination: 'Team', body: 'Hello' }, 'test');
    const input = { commandId: crypto.randomUUID(), draft: { id, revision: 1, action: 'approve' } };
    const approved = await changeDraft(session, owner, input, 'test');
    const accepted: string[] = [];
    const sink = async (draft: Draft) => {
      if (mode === 'rejected') return 'failed' as const;
      accepted.push(draft.id);
      if (mode === 'interrupted') session = await open();
      throw new Error('Receipt lost');
    };
    const dispatch = () => dispatchTestDraft(session, owner, approved, sink);
    const expected = mode === 'rejected' ? 'failed' : 'delivery-unknown';
    if (mode === 'interrupted') await assert.rejects(dispatch());
    else assert.equal((await dispatch()).status, expected);
    session = await open();
    assert.equal((await readDrafts(session, owner, 'test')).drafts[0].status, expected);
    assert.equal((await changeDraft(session, owner, input, 'test')).status, expected);
    await assert.rejects(changeDraft(session, owner, { ...input, commandId: crypto.randomUUID() }, 'test'), { status: 409 });
    await assert.rejects(dispatch(), { status: 409 });
    assert.deepEqual(accepted, mode === 'rejected' ? [] : [id]);
  }
});

test('a parked Pi tool survives a fresh registry and only runs on approval', { timeout: 15000 }, async (t) => {
  const db = await startStorage(':memory:', storageToken);
  t.after(db.close);
  const decision = defineSignal({ name: 'demo.decision', version: 1, schema: obj({ allow: bool() }) });
  const drafts: string[] = [];
  async function open() {
    const registry = createRegistry();
    registry.install(defineExtension({
      name: 'demo',
      tools: [defineTool({
        name: 'draft', description: 'Record a sample draft', parameters: obj({ title: str() }),
        async execute({ title }) {
          drafts.push(title);
          return { output: [{ type: 'text', text: 'Recorded' }] };
        },
      })],
      hooks: [hook(ToolTask, {
        async beforeTool(call, api, ctx) {
          const key = JSON.stringify(call.arguments);
          const answer = await api.readSignal(decision, key, ctx);
          if (!answer) return { sleep: { signals: [decision.key(key)] } };
          if (answer.kind !== 'value' || !answer.value.allow) return { block: 'Denied' };
        },
      })],
    }));
    const models = createModels();
    const faux = fauxProvider();
    models.setProvider(faux.provider);
    const storage = await connect(db.url, storageToken, {});
    const harness = await Harness.open(storage, { models, registry }, context);
    const root = await harness.root(context, { agent: { model: { provider: 'faux', modelId: 'faux-1' } } });
    return { harness, root, storage, faux };
  }
  let app = await open();
  t.after(() => app.harness.close(context));
  for (const allow of [false, true]) {
    const args = { title: 'Trip notes' };
    const input = { type: 'input', content: 'Draft trip notes', requestId: crypto.randomUUID() } as const;
    app.faux.setResponses([fauxAssistantMessage(fauxToolCall('draft', args), { stopReason: 'toolUse' })]);
    const original = await app.root.submit(input, context);
    const sleeping = async () => (await app.storage.scanTasks({ status: 'sleeping' }, 1, undefined, context)).items[0];
    await t.waitFor(async () => assert.ok(await sleeping()));
    await app.harness.close(context);
    app = await open();
    const parked = await sleeping();
    assert.ok(parked);
    assert.deepEqual(drafts, []);
    app.faux.setResponses([fauxAssistantMessage('Finished')]);
    app.harness.resume();
    const retry = await app.root.submit(input, context);
    assert.equal(retry.id, original.id);
    assert.equal(await app.harness.signal(parked.id, decision, JSON.stringify(args), { allow }, context), 'delivered');
    assert.equal((await retry.wait(context)).status, 'done');
    assert.deepEqual(drafts, allow ? ['Trip notes'] : []);
  }
});

async function runner(t: TestContext, url: string) {
  const child = spawn(process.execPath, ['src/runner.ts'], {
    env: { STORAGE_TOKEN: storageToken, STORAGE_URL: url, API_TOKEN: apiToken, PORT: '0' },
    stdio: ['ignore', 'pipe', 'inherit'],
  });
  const exited = once(child, 'exit');
  async function stop() {
    child.kill('SIGKILL');
    await exited;
  }
  t.after(stop);
  const address = await Promise.race([
    once(child.stdout, 'data').then(([data]) => String(data).trim()),
    exited.then(() => {
      throw new Error('Runner exited before listening');
    }),
  ]);
  return {
    stop,
    submit: () => fetch(address + '/requests', post),
    get: () => fetch(address + '/requests/demo-1', { headers }),
  };
}

test(
  'Pi recovers one uncertain submission after both admission replies are lost and processes restart',
  { timeout: 15000 },
  async (t) => {
    const dir = await mkdtemp('test-storage-');
    const path = dir + '/storage.sqlite';
    let db = await startStorage(path, storageToken);
    t.after(async () => {
      await db.close();
      await rm(dir, { recursive: true });
    });
    let drops = 0;
    const network = await proxy(db.url, (body) => {
      if (JSON.parse(body).method !== 'commit' || !body.includes('demo-1')) return false;
      drops++;
      return true;
    });
    t.after(network.close);
    const first = await runner(t, network.url);
    assert.equal((await first.submit()).status, 503);
    assert.equal(drops, 2);
    await first.stop();
    await db.close();
    db = await startStorage(path, storageToken);
    const second = await runner(t, db.url);
    const recovered = await (await second.get()).json();
    assert.equal(recovered.requestId, 'demo-1');
    const retry = await second.submit();
    assert.equal(retry.status, 200);
    assert.partialDeepStrictEqual(await retry.json(), { id: recovered.id, status: 'done' });
    await second.stop();
    const third = await runner(t, db.url);
    assert.partialDeepStrictEqual(await (await third.get()).json(), {
      id: recovered.id,
      status: 'done',
    });
    const reader = await connect(db.url, storageToken);
    assert.equal((await reader.scanSubmissions({}, 10, undefined, context)).items.length, 1);
    assert.equal(await db.effectCount(), 1);
  },
);

test(
  'storage loss before synthetic work prevents continuation and acknowledgment',
  { timeout: 10000 },
  async (t) => {
    const db = await startStorage(':memory:', storageToken);
    t.after(db.close);
    let placed = false;
    const network = await proxy(db.url, (body) => {
      if (body.includes('demo-1') && body.includes('"status":"placed"')) placed = true;
      return placed && JSON.parse(body).method === 'conversation';
    });
    t.after(network.close);
    const app = await startRunner(network.url, storageToken, auth);
    t.after(app.close);
    const endpoint = app.url + '/requests';
    assert.equal((await fetch(endpoint, { ...post, headers: {} })).status, 401);
    assert.equal((await fetch(endpoint, { ...post, body: '{"requestId":"control"}' })).status, 200);
    assert.equal(await db.effectCount(), 1);
    assert.equal((await fetch(endpoint, post)).status, 503);
    assert.equal(placed, true);
    assert.equal(await db.effectCount(), 1);
  },
);

test('a successful check in flight cannot authorize work after storage stops', { timeout: 10000 }, async (t) => {
  const dir = await mkdtemp('test-storage-');
  const path = dir + '/storage.sqlite';
  let db = await startStorage(path, storageToken);
  let stopped: Promise<void> | undefined;
  t.after(async () => {
    await (stopped ?? db.close());
    await rm(dir, { recursive: true });
  });
  let placed = false;
  const network = await proxy(db.url, (body) => {
    if (body.includes('demo-1') && body.includes('"status":"placed"')) placed = true;
    if (placed && JSON.parse(body).method === 'conversation') stopped ??= db.close();
    return false;
  });
  t.after(network.close);
  const app = await startRunner(network.url, storageToken, auth);
  t.after(app.close);
  assert.equal((await fetch(app.url + '/requests', post)).status, 503);
  assert.ok(stopped);
  await stopped;
  db = await startStorage(path, storageToken);
  stopped = undefined;
  assert.equal(await db.effectCount(), 0);
  const replacement = await startRunner(db.url, storageToken, auth);
  t.after(replacement.close);
  assert.equal((await fetch(replacement.url + '/requests', post)).status, 200);
  assert.equal(await db.effectCount(), 1);
});

test('the same runner resumes uncertain work after lost admission and renewal replies', { timeout: 15000 }, async (t) => {
  const db = await startStorage(':memory:', storageToken);
  t.after(db.close);
  let lost = 0;
  const renewalFaults = [true, 429, 408];
  const network = await proxy(db.url, (body) => {
    const { method } = JSON.parse(body);
    if (method === 'commit' && body.includes('demo-1') && lost < 2) {
      lost++;
      return true;
    }
    if (method === 'renew') return renewalFaults.shift() ?? false;
    return false;
  });
  t.after(network.close);
  const app = await startRunner(network.url, storageToken, auth);
  t.after(app.close);
  const endpoint = app.url + '/requests';
  assert.equal((await fetch(endpoint, post)).status, 503);
  await t.waitFor(async () => {
    const response = await fetch(endpoint + '/demo-1', { headers });
    assert.equal((await response.json()).status, 'done');
  }, { timeout: 10000, interval: 100 });
  assert.equal(renewalFaults.length, 0);
  assert.equal((await fetch(endpoint, post)).status, 200);
  assert.equal(await db.effectCount(), 1);
});

test('concurrent maximum-length keys and duplicate deliveries produce one effect per input', async (t) => {
  const db = await startStorage(':memory:', storageToken);
  t.after(db.close);
  const app = await startRunner(db.url, storageToken, auth);
  t.after(app.close);
  const endpoint = app.url + '/requests';
  const keys = Array.from({ length: 16 }, (_, i) => String(i).padStart(64, 'x'));
  const ids = await Promise.all([...keys, ...keys].map(async (requestId) => {
    const response = await fetch(endpoint, { ...post, body: JSON.stringify({ requestId }) });
    assert.equal(response.status, 200);
    const record = await response.json();
    assert.partialDeepStrictEqual(record, { requestId, status: 'done' });
    return record.id;
  }));
  assert.deepEqual(ids.slice(0, keys.length), ids.slice(keys.length));
  assert.equal(new Set(ids).size, keys.length);
  assert.equal((await fetch(endpoint, { ...post, body: 'x'.repeat(1025) })).status, 413);
  const remote = await connect(db.url, storageToken);
  const completed = (await remote.scanSubmissions({}, 1, undefined, context)).items[0];
  // A separate commit has a new receipt ID. The sink must independently deduplicate it.
  const replay = await remote.commit([[{ type: 'submission', value: completed }]], () => {}, context);
  assert.equal(replay.stored, 1);
  assert.equal(await db.effectCount(), keys.length);
});

test('an offline store cannot be replaced by cached success', async (t) => {
  const db = await startStorage(':memory:', storageToken);
  const app = await startRunner(db.url, storageToken, auth);
  t.after(app.close);
  const endpoint = app.url + '/requests';
  try {
    const admitted = await fetch(endpoint, post);
    assert.equal(admitted.status, 200);
    const repeat = await fetch(endpoint, post);
    assert.deepEqual(await repeat.json(), await admitted.json());
    assert.equal(await db.effectCount(), 1);
  } finally {
    await db.close();
  }
  assert.equal((await fetch(endpoint + '/demo-1', { headers })).status, 503);
  assert.equal((await fetch(endpoint, post)).status, 503);
  assert.equal((await fetch(endpoint, { ...post, body: '{"requestId":"new"}' })).status, 503);
});
