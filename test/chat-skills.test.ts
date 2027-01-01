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
import { readSchedules, scheduleExtension } from '../src/schedules.ts';
import { connect } from '../src/remote.ts';
import { workspace } from '../src/workspace.ts';
import { startStorage } from './backend.ts';
import { fixture } from './chat-fixture.ts';

const catalog = loadSkills(fileURLToPath(new URL('../runtime-skills', import.meta.url)));

async function runtime(t: TestContext, call: Parameters<typeof fixture>[0] = { title: 'Pinned task' }) {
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
    async open(skills: SkillCatalog = catalog, enabled = true) {
      await channel?.close();
      await harness?.close(context);
      const registry = createRegistry();
      const extension = workspaceExtension(() => harness!, enabled, skills);
      registry.install(extension);
      const scheduler = scheduleExtension(() => channel!.read());
      registry.install(scheduler.extension);
      const models = createModels();
      models.setProvider(chatProvider({ apiKey: 'fixture', async fetch(_url, init) {
        payloads.push(String(init?.body));
        return fixture(++requests % 2 ? call : 'Finished');
      } }, () => harness!));
      const storage = await connect(db.url, token, {});
      harness = await Harness.open(storage, { models, registry, settings: {
        extensions: [], compaction: { enabled: false }, retry: { enabled: false, maxRetries: 0 },
        stream: { maxRetries: 0 }, afterFailedRun: 'continue', followUpMode: 'one-at-a-time',
      } }, context);
      await harness.root(context, { agent: { extensions: [] } });
      channel = await openChat(harness, storage, enabled, extension, skills);
      if (!channel.paused) scheduler.resume(harness);
      return { harness, storage, channel };
    },
  };
}

const reminder = { title: 'Water plants', kind: 'reminder', date: '2035-06-01', time: '09:00', zone: 'UTC', daily: false };

test('A schedule proposal survives restart and denial never creates a task or schedule', async t => {
  const app = await runtime(t, { tool: 'schedules_propose', args: reminder });
  let { channel } = await app.open();
  await channel.submit({ requestId: crypto.randomUUID(), text: 'Remind me', skills: ['managing-schedules'] });
  await t.waitFor(async () => assert.equal((await channel.read()).runs[0].status, 'waiting'));
  const preview = (await channel.read()).runs[0].decision!;
  assert.deepEqual(preview, { id: preview.id, title: reminder.title, next: Date.UTC(2035, 5, 1, 9),
    schedule: { ...reminder, id: preview.id, revision: 0 } });
  const restarted = await app.open();
  channel = restarted.channel;
  assert.deepEqual((await channel.read()).runs[0].decision, preview);
  await channel.submit({ decisionId: preview.id, allow: false });
  await t.waitFor(async () => assert.equal((await channel.read()).runs[0].status, 'completed'));
  assert.deepEqual((await channel.read()).runs[0].steps,
    ['Accepted', 'Running', 'Schedule proposed', 'Schedule denied', 'Completed']);
  await assert.rejects(channel.submit({ decisionId: preview.id, allow: true }), { status: 409 });
  assert.deepEqual((await readSchedules(restarted.harness)).records, []);
  assert.deepEqual((await restarted.harness.snapshot(workspace, context))?.tasks ?? [], []);
});

test('A pending brief cannot be approved while Chat is disabled or a reviewed package is missing', async t => {
  const app = await runtime(t, { tool: 'schedules_propose', args: { ...reminder, kind: 'brief', daily: true } });
  let current = await app.open();
  await current.channel.submit({ requestId: crypto.randomUUID(), text: 'Daily brief', skills: ['managing-schedules'] });
  await t.waitFor(async () => assert.equal((await current.channel.read()).runs[0].status, 'waiting'));
  const id = (await current.harness.snapshot(chat, context))!.conversationId!;
  const parked = await pendingDecision(current.storage, await current.harness.snapshot(LiveDoc, id, context));
  assert.ok(parked);
  const approval = { decisionId: parked.preview.id, allow: true };
  current = await app.open(catalog, false);
  await assert.rejects(current.channel.submit(approval), { status: 503 });
  current = await app.open({ list: () => [], resolve() { throw new Error('Missing'); } });
  await assert.rejects(current.channel.submit(approval), { status: 409 });
  assert.equal(await current.harness.signal(parked.taskId, decision, parked.key, { allow: true }, context), 'delivered');
  current.harness.resume();
  await t.waitFor(async () => assert.equal((await current.channel.read()).runs[0].status, 'failed'));
  assert.deepEqual((await readSchedules(current.harness)).records, []);
  assert.equal(app.requests(), 1);
});

test('Only the owner-confirmed schedule is saved, and only Status can read it', async t => {
  const call = { tool: 'schedules_propose', args: reminder as object };
  const app = await runtime(t, call);
  const { channel, harness } = await app.open();
  async function ask(skills: string[], status = 'completed') {
    await channel.submit({ requestId: crypto.randomUUID(), text: 'Schedule check', skills });
    await t.waitFor(async () => assert.equal((await channel.read()).runs.at(-1)?.status, status));
    return (await channel.read()).runs.at(-1)!;
  }
  for (const skills of [[], ['reviewing-status']]) assert.ok((await ask(skills)).steps.includes('Tool failed'));
  const { id: decisionId, schedule } = (await ask(['managing-schedules'], 'waiting')).decision!;
  for (const edit of [{ id: crypto.randomUUID() }, { revision: 1 }, { zone: 'Unknown' }, { cancel: true },
    { kind: 'brief', daily: true, preferences: { city: 'x'.repeat(81), nba: '', nfl: '' } }]) {
    await assert.rejects(channel.submit({ decisionId, allow: true, schedule: { ...schedule, ...edit }, next: Date.UTC(2035, 5, 1, 9) }), { status: 400 });
  }
  await assert.rejects(channel.submit({ decisionId, allow: false, schedule }), { status: 400 });
  assert.deepEqual((await readSchedules(harness)).records, []);
  const edited = { ...schedule!, title: 'Water ferns', time: '10:30' };
  await assert.rejects(channel.submit({ decisionId, allow: true, schedule: edited }), { status: 400 });
  await assert.rejects(channel.submit({ decisionId, allow: true, schedule: edited, next: Date.UTC(2035, 5, 1, 9) }), { status: 400 });
  await channel.submit({ decisionId, allow: true, schedule: edited, next: Date.UTC(2035, 5, 1, 10, 30) });
  await t.waitFor(async () => assert.equal((await channel.read()).runs.at(-1)?.status, 'completed'));
  assert.ok((await channel.read()).runs.at(-1)?.steps.includes('Schedule saved'));
  assert.deepEqual((await readSchedules(harness)).records, [
    { ...edited, revision: 1, cancelled: false, next: Date.UTC(2035, 5, 1, 10, 30) },
  ]);
  call.tool = 'schedules_status';
  call.args = {};
  for (const skills of [[], ['managing-schedules']]) assert.ok((await ask(skills)).steps.includes('Tool failed'));
  assert.ok((await ask(['reviewing-status'])).steps.includes('Status checked'));
  assert.match(JSON.parse(app.payloads.at(-1)!).input.at(-1).output, /Water ferns/);
});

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
