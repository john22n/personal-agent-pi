import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import test, { type TestContext } from 'node:test';
import { BACKGROUND_CONTEXT as context } from '@earendil-works/chord/context';
import { createModels } from '@earendil-works/pi-ai';
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from '@earendil-works/pi-ai/providers/faux';
import { createRegistry, defineExtension, defineTool, Harness, LiveDoc } from '@earendil-works/pi-durable';
import { obj } from '@earendil-works/pi-schema';
import { chat, decision, pendingDecision, taskTool, workspaceExtension } from '../src/chat-approval.ts';
import { openChat } from '../src/chat.ts';
import { chatProvider } from '../src/chat-provider.ts';
import type { SkillCatalog } from '../src/chat-skills.ts';
import { loadSkills } from '../src/runtime-skills.ts';
import { connect } from '../src/remote.ts';
import { workspace } from '../src/workspace.ts';
import { startStorage } from './backend.ts';
import { fixture } from './chat-fixture.ts';

const catalog = loadSkills(fileURLToPath(new URL('../runtime-skills', import.meta.url)));

async function runtime(t: TestContext) {
  const token = crypto.randomUUID();
  const db = await startStorage(':memory:', token);
  let harness: Harness | undefined;
  let channel: Awaited<ReturnType<typeof openChat>> | undefined;
  let requests = 0;
  const payloads: string[] = [];
  t.after(async () => { await channel?.close(); await harness?.close(context); await db.close(); });
  return {
    requests: () => requests,
    payloads,
    async open(skills: SkillCatalog = catalog) {
      await channel?.close();
      await harness?.close(context);
      const registry = createRegistry();
      const extension = workspaceExtension(() => harness!, true, skills);
      registry.install(extension);
      const models = createModels();
      models.setProvider(chatProvider({ apiKey: 'fixture', async fetch(_url, init) {
        payloads.push(String(init?.body));
        return fixture(++requests % 2 ? { title: 'Pinned task' } : 'Finished');
      } }, () => harness!));
      const storage = await connect(db.url, token, {});
      harness = await Harness.open(storage, { models, registry, settings: {
        extensions: [], compaction: { enabled: false }, retry: { enabled: false, maxRetries: 0 },
        stream: { maxRetries: 0 }, afterFailedRun: 'continue', followUpMode: 'one-at-a-time',
      } }, context);
      channel = await openChat(harness, storage, true, extension, skills);
      if (!channel.paused) harness.resume();
      return { harness, storage, channel };
    },
  };
}

test('History projects only safe pin fields for settled and queued inputs without consulting the catalog', async t => {
  const app = await runtime(t);
  const { harness, channel } = await app.open();
  const id = (await harness.snapshot(chat, context))!.conversationId!;
  const conversation = (await harness.conversation(id, context))!;
  const historic = { name: 'retired-skill', version: '0.1.0', digest: '0'.repeat(64) };
  const skills = [null, { ...historic, name: 12 }, { ...historic, name: 'bad name' },
    { ...historic, name: 'bad-version', version: {} }, { ...historic, name: 'bad-digest', digest: 'invalid' },
    { ...historic, instructions: 'PRIVATE' }];
  async function admit(queued: boolean) {
    const requestId = crypto.randomUUID();
    await conversation.submit({ type: 'input', requestId, content: 'Historic', whenBusy: 'followUp',
      entry: { kind: 'owner.input', data: { requestId, createdAt: Date.now(), queued, skills } },
    }, context);
    return requestId;
  }
  const requestId = await admit(false);
  await t.waitFor(async () => assert.equal((await channel.read()).runs[0].status, 'failed'));
  await assert.rejects(channel.submit({ requestId, text: 'Historic' }), { status: 409 });
  await channel.submit({ requestId: crypto.randomUUID(), text: 'Create task' });
  await t.waitFor(async () => assert.equal((await channel.read()).runs[1].status, 'waiting'));
  await admit(true);
  const restarted = await app.open();
  const { paused, runs } = await restarted.channel.read();
  assert.ok(paused);
  assert.equal(runs[2].status, 'queued');
  assert.deepEqual(runs[0].skills, [historic]);
  assert.deepEqual(runs[2].skills, [historic]);
  assert.equal(app.requests(), 1);
});

for (const mismatch of ['missing', 'version', 'digest'] as const) {
  test(`Pending ${mismatch} mismatch pauses before recovery; even a forced wake cannot create a task or dispatch inference`, async t => {
    const app = await runtime(t);
    let current = await app.open();
    await current.channel.submit({ requestId: crypto.randomUUID(), text: 'Create task', skills: ['managing-work'] });
    await t.waitFor(async () => assert.equal((await current.channel.read()).runs[0].status, 'waiting'));
    const id = (await current.harness.snapshot(chat, context))!.conversationId!;
    const parked = await pendingDecision(current.storage, await current.harness.snapshot(LiveDoc, id, context));
    assert.ok(parked);
    const pins = (await current.channel.read()).runs[0].skills;
    const incompatible: SkillCatalog = {
      list: () => catalog.list(),
      resolve(name) {
        if (mismatch === 'missing') throw new Error('Missing fixture package');
        return { ...catalog.resolve(name), [mismatch]: mismatch === 'version' ? '2.0.0' : '0'.repeat(64) };
      },
    };
    current = await app.open(incompatible);
    assert.match((await current.channel.read()).paused!, /missing or incompatible/);
    assert.deepEqual((await current.channel.read()).runs[0].skills, pins);
    await assert.rejects(current.channel.submit({ decisionId: parked.preview.id, allow: true }), { status: 409 });
    // Exercise the execution-time check independently of the normal startup pause.
    assert.equal(await current.harness.signal(parked.taskId, decision, parked.key, { allow: true }, context), 'delivered');
    current.harness.resume();
    await t.waitFor(async () => assert.equal((await current.channel.read()).runs[0].status, 'failed'));
    assert.deepEqual((await current.harness.snapshot(workspace, context))?.tasks ?? [], []);
    assert.equal(app.requests(), 1);
    current = await app.open();
    assert.equal(current.channel.paused, undefined);
    await current.channel.submit({ requestId: crypto.randomUUID(), text: 'After failure' });
    await t.waitFor(async () => assert.equal((await current.channel.read()).runs[1].status, 'completed'));
    assert.doesNotMatch(app.payloads[1], /# managing-work/);
  });
}

test('Restoring compatible packages reopens the exact approval and preserves pins on every tool turn', async t => {
  const app = await runtime(t);
  let current = await app.open();
  const input = { requestId: crypto.randomUUID(), text: 'Create task', skills: ['reviewing-status', 'managing-work'] };
  await current.channel.submit(input);
  await t.waitFor(async () => assert.equal((await current.channel.read()).runs[0].status, 'waiting'));
  const before = (await current.channel.read()).runs[0];
  await current.channel.submit({ requestId: crypto.randomUUID(), text: 'Queued workflow', skills: ['managing-memory'] });
  const queuedPins = (await current.channel.read()).runs[1].skills;
  current = await app.open({ list: () => [], resolve() { throw new Error('Missing'); } });
  assert.ok(current.channel.paused);
  current = await app.open();
  assert.equal(current.channel.paused, undefined);
  assert.deepEqual((await current.channel.read()).runs[0].decision, before.decision);
  await current.channel.submit(input);
  await current.channel.submit({ decisionId: before.decision!.id, allow: true });
  await t.waitFor(async () => assert.equal((await current.channel.read()).runs[1].status, 'completed'));
  assert.deepEqual((await current.channel.read()).runs[0].skills, before.skills);
  assert.deepEqual((await current.channel.read()).runs[1].skills, queuedPins);
  assert.equal((await current.harness.snapshot(workspace, context))!.tasks[0].title, 'Pinned task');
  assert.equal(app.requests(), 4);
  for (const payload of app.payloads.slice(0, 2)) {
    assert.ok(payload.indexOf('# reviewing-status') < payload.indexOf('# managing-work'));
    assert.match(payload, /# managing-work/);
  }
  for (const payload of app.payloads.slice(2)) {
    assert.match(payload, /# managing-memory/);
    assert.doesNotMatch(payload, /# managing-work|# reviewing-status/);
  }
});

test('The protected tool refuses nested calls even with managing-work selected', async t => {
  const token = crypto.randomUUID();
  const db = await startStorage(':memory:', token);
  let harness: Harness;
  t.after(async () => { await harness?.close(context); await db.close(); });
  const registry = createRegistry();
  const extension = workspaceExtension(() => harness, true, catalog);
  let nested: unknown;
  const probe = defineExtension({ name: 'fixture.probe', tools: [defineTool({
    name: 'fixture_probe', description: 'Run a deterministic nested-call fixture.', parameters: obj({}),
    async execute(_args, api, ctx) {
      nested = await api.executeTool(taskTool, { title: 'Forbidden nested task' }, ctx);
      return { output: [{ type: 'text', text: 'Fixture complete' }] };
    },
  })] });
  registry.install(extension);
  registry.install(probe);
  const models = createModels();
  const faux = fauxProvider();
  models.setProvider(faux.provider);
  faux.setResponses([
    fauxAssistantMessage(fauxToolCall('fixture_probe', {}), { stopReason: 'toolUse' }),
    fauxAssistantMessage('Finished'),
  ]);
  harness = await Harness.open(await connect(db.url, token, {}), { models, registry }, context);
  const conversation = await harness.createConversation({
    ownership: { kind: 'ownerless' }, agent: { model: { provider: 'faux', modelId: 'faux-1' }, extensions: [extension, probe] },
    async init(tx, id) { (await tx.doc(chat)).conversationId = id; },
  }, context);
  const { name, version, digest } = catalog.resolve('managing-work');
  harness.resume();
  const submission = await conversation.submit({ type: 'input', content: 'Probe', requestId: crypto.randomUUID(),
    entry: { kind: 'owner.input', data: { skills: [{ name, version, digest }] } },
  }, context);
  assert.equal((await submission.wait(context)).status, 'done');
  assert.partialDeepStrictEqual(nested, { isError: true });
  assert.deepEqual((await harness.snapshot(workspace, context))?.tasks ?? [], []);
});
