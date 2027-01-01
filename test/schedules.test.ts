import assert from 'node:assert/strict';
import { once } from 'node:events';
import { request } from 'node:http';
import test, { type TestContext } from 'node:test';
import { BACKGROUND_CONTEXT as context } from '@earendil-works/chord/context';
import { createModels } from '@earendil-works/pi-ai/models';
import { createRegistry, Harness } from '@earendil-works/pi-durable';
import { exportJWK, generateKeyPair, SignJWT } from 'jose';
import { authFromEnv } from '../src/access.ts';
import { connect } from '../src/remote.ts';
import { startRunner } from '../src/runner.ts';
import { readSchedules, saveSchedule, scheduleExtension } from '../src/schedules.ts';
import type { Rule } from '../src/schedule-types.ts';
import { resolveTime } from '../src/schedule-time.ts';
import { saveWorkspace } from '../src/workspace.ts';
import { startStorage } from './backend.ts';

const due = Date.parse('2027-03-13T14:00Z');
function command(overrides: Partial<Rule> = {}) {
  const record: Rule = {
    id: crypto.randomUUID(), revision: 0, title: 'Check notes', kind: 'reminder',
    date: '2027-03-13', time: '09:00', zone: 'America/New_York', daily: false, ...overrides,
  };
  return { commandId: crypto.randomUUID(), record, next: resolveTime(record.date, record.time, record.zone) };
}

async function setup(t: TestContext, readChat: Parameters<typeof scheduleExtension>[0] = async () => ({ runs: [] })) {
  const token = crypto.randomUUID();
  const db = await startStorage(':memory:', token);
  let harness: Harness;
  let clock = due - 60000;
  t.mock.method(Date, 'now', () => clock);
  t.after(async () => { await harness.close(context); await db.close(); });
  async function open(now: number, resumeAt = now) {
    await harness?.close(context);
    clock = now;
    const registry = createRegistry();
    const scheduler = scheduleExtension(readChat);
    registry.install(scheduler.extension);
    harness = await Harness.open(await connect(db.url, token, {}), {
      models: createModels(), registry,
    }, context);
    await harness.root(context);
    clock = resumeAt;
    scheduler.resume(harness);
    return harness;
  }
  return { harness: await open(due - 60000), open };
}

test('overlapping saves and restart retries return one receipt; distinct reminders both survive downtime', async t => {
  const { harness, open } = await setup(t);
  const input = command();
  const saved = { ...input.record, revision: 1, next: due, cancelled: false };
  assert.deepEqual(await Promise.all([saveSchedule(harness, input), saveSchedule(harness, input)]), [saved, saved]);
  await saveSchedule(harness, command());
  await t.waitFor(() => assert.equal(harness.wake().at, due));
  const reopened = await open(due - 1000, due + 59000);
  await t.waitFor(async () => assert.equal((await readSchedules(reopened)).deliveries.length, 2));
  const recovered = await open(due + 7200000);
  assert.deepEqual(await saveSchedule(recovered, input), saved);
  await assert.rejects(saveSchedule(recovered, { ...input, next: due + 3600000 }), { status: 400 });
  const { records, deliveries } = await readSchedules(recovered);
  assert.equal(deliveries.length, 2);
  assert.equal(new Set(deliveries.map(d => d.id)).size, 2);
  assert.ok(deliveries.every(d => d.late && d.status === 'delivered' && d.attempts === 1));
  assert.ok(records.every(r => r.next === null));
});

test('edit supersedes a deadline, rejects stale revisions, and cancellation removes the wake', async t => {
  const { harness, open } = await setup(t);
  const input = command();
  await saveSchedule(harness, input);
  await t.waitFor(() => assert.equal(harness.wake().at, due));
  const edit = command({ ...input.record, revision: 1, time: '10:00' });
  await saveSchedule(harness, edit);
  await t.waitFor(() => assert.equal(harness.wake().at, due + 3600000));
  const stale = await saveSchedule(harness, command(edit.record));
  assert.ok(stale instanceof Response && stale.status === 409);
  await saveSchedule(harness, { ...command({ ...edit.record, revision: 2 }), cancel: true });
  await t.waitFor(() => assert.deepEqual(harness.wake(), { active: false }));
  const reopened = await open(due + 7200000);
  assert.deepEqual(await readSchedules(reopened), {
    records: [{ ...edit.record, revision: 3, cancelled: true, next: null }], deliveries: [],
  });
});

test('invalid rules, changed retries and quota overflow leave owner records intact', async t => {
  const { harness } = await setup(t);
  const preferences = { city: '', nba: '', nfl: '' };
  for (const invalid of [null, { ...command(), next: due + 3600000 }, { ...command(), next: undefined },
    command({ kind: 'brief', daily: true, preferences: { ...preferences, city: ' A' } }),
    command({ zone: 'Mars' }), command({ date: '2027-02-29' }), command({ time: '08:00' }),
    command({ kind: 'brief' }), command({ preferences }), command({ title: ' ' }),
    command({ kind: 'brief', daily: true, preferences: { ...preferences, city: 'x'.repeat(81) } })]) {
    await assert.rejects(saveSchedule(harness, invalid), { status: 400 });
  }
  const brief = command({ kind: 'brief', daily: true, preferences });
  const saved = await saveSchedule(harness, brief);
  assert.deepEqual(await saveSchedule(harness, brief), saved);
  await assert.rejects(saveSchedule(harness, { ...brief, cancel: true }), { status: 400 });
  for (let i = 1; i < 16; i++) await saveSchedule(harness, command());
  await assert.rejects(saveSchedule(harness, command()), { status: 429 });
  assert.equal((await readSchedules(harness)).records.length, 16);
});

test('DST recovery delivers each late reminder but one brief from current tasks and approval', async t => {
  const decision = { id: crypto.randomUUID(), title: 'Pending' };
  const { harness, open } = await setup(t, async () => ({ runs: [{ decision }] }));
  const preferences = { city: '', nba: '', nfl: '' };
  await saveSchedule(harness, command({ daily: true, kind: 'brief', preferences }));
  await saveSchedule(harness, command({ daily: true }));
  const task = { id: crypto.randomUUID(), title: 'Due today', due: '2027-03-15' };
  await saveWorkspace(harness, { commandId: crypto.randomUUID(), kind: 'task',
    record: { ...task, revision: 0, projectId: null, status: 'open' } });
  const now = Date.parse('2027-03-15T14:00Z');
  const reopened = await open(now);
  const next = Date.parse('2027-03-16T13:00Z');
  await t.waitFor(async () => assert.ok((await readSchedules(reopened)).records.every(r => r.next === next)));
  const { deliveries } = await readSchedules(reopened);
  assert.equal(deliveries.length, 4);
  const latest = Date.parse('2027-03-15T13:00Z');
  assert.deepEqual(deliveries.filter(d => d.kind === 'reminder').map(d => d.due).sort(),
    [due, Date.parse('2027-03-14T13:00Z'), latest]);
  assert.partialDeepStrictEqual(deliveries.find(d => d.kind === 'brief'), {
    late: true, missed: 2, due: latest, brief: { at: now, tasks: [task], approval: decision, feeds: {}, preferences },
  });
});

test('daily reminders remain accessible across multiple history pages after downtime and restart', async t => {
  const { harness, open } = await setup(t);
  await saveSchedule(harness, command({ daily: true }));
  const reopened = await open(Date.parse('2027-05-02T14:00Z'));
  await t.waitFor(async () => assert.equal((await readSchedules(reopened)).records[0].next,
    Date.parse('2027-05-03T13:00Z')), { timeout: 15000 });
  const recovered = await open(Date.parse('2027-05-02T15:00Z'));
  const latest = await readSchedules(recovered);
  assert.ok(latest.pages && latest.pages >= 2);
  const deliveries = [...latest.deliveries];
  for (let page = latest.pages; page > 0; page--) {
    deliveries.push(...(await readSchedules(recovered, page)).deliveries);
  }
  assert.equal(deliveries.length, 51);
  assert.equal(new Set(deliveries.map(d => d.due)).size, 51);
  assert.equal(Math.min(...deliveries.map(d => d.due)), due);
  assert.ok(deliveries.every(d => d.status === 'delivered' && d.missed === 0));
});

test('inactive slots are reclaimed without erasing deliveries or replaying cancelled edited rules', async t => {
  const { harness, open } = await setup(t);
  const completed = command();
  await saveSchedule(harness, completed);
  const reopened = await open(due);
  await t.waitFor(async () => assert.equal((await readSchedules(reopened)).deliveries.length, 1));
  const history = (await readSchedules(reopened)).deliveries;
  const original = command({ date: '2030-01-01' });
  await saveSchedule(reopened, original);
  const edited = command({ ...original.record, revision: 1, date: '2029-01-01' });
  await saveSchedule(reopened, edited);
  await saveSchedule(reopened, { ...command({ ...edited.record, revision: 2 }), cancel: true });
  for (let n = 0; n < 130; n++) {
    const input = command({ date: '2028-01-01' });
    await saveSchedule(reopened, input);
    await saveSchedule(reopened, { ...command({ ...input.record, revision: 1 }), cancel: true });
  }
  const recovered = await open(due + 60000);
  const snapshot = await readSchedules(recovered);
  assert.equal(snapshot.records.length, 128);
  assert.deepEqual(snapshot.deliveries, history);
  assert.ok(!snapshot.records.some(r => r.id === original.record.id));
  for (const replay of [original, edited, command(original.record), command({ ...edited.record, revision: 0 })]) {
    await assert.rejects(saveSchedule(recovered, replay), { status: 400 });
  }
  assert.deepEqual(await readSchedules(recovered), snapshot);
});

test('cancellation during a brief read wins before delivery commits', async t => {
  const started = Promise.withResolvers<void>();
  const finish = Promise.withResolvers<{ runs: [] }>();
  const { harness, open } = await setup(t, () => { started.resolve(); return finish.promise; });
  const input = command({ daily: true, kind: 'brief' });
  await saveSchedule(harness, input);
  const reopened = await open(due);
  await started.promise;
  try {
    await saveSchedule(reopened, { ...command({ ...input.record, revision: 1 }), cancel: true });
  } finally {
    finish.resolve({ runs: [] });
  }
  await t.waitFor(() => assert.deepEqual(reopened.wake(), { active: false }));
  assert.deepEqual((await readSchedules(reopened)).deliveries, []);
});

test('brief generation retries one occurrence across restarts and stops after attempt three', async t => {
  let attempts = 0;
  const { harness, open } = await setup(t, async () => { attempts++; throw new Error('Unavailable'); });
  await saveSchedule(harness, command({ kind: 'brief', daily: true }));
  let now = due;
  let id: string | undefined;
  for (let n = 1; n <= 3; n++) {
    const reopened = await open(now);
    await t.waitFor(async () => assert.equal((await readSchedules(reopened)).deliveries[0]?.attempts, n));
    const { deliveries } = await readSchedules(reopened);
    assert.equal(deliveries.length, 1);
    const [result] = deliveries;
    id ??= result.id;
    assert.equal(result.id, id);
    assert.equal(result.status, n < 3 ? 'retry' : 'failed');
    assert.equal(result.deliveredAt, undefined);
    if (n < 3) {
      assert.ok(result.retryAt && result.retryAt > now);
      now = result.retryAt;
    } else assert.equal(reopened.wake().at, Date.parse('2027-03-14T13:00Z'));
  }
  assert.equal(attempts, 3);
});

test('only browser owners can schedule; Pi delivers without a model or synthetic request', async t => {
  const token = crypto.randomUUID();
  const db = await startStorage(':memory:', token);
  const apiToken = crypto.randomUUID();
  let app = await startRunner(db.url, token, { mode: 'bearer', apiToken });
  let closed = false;
  t.after(async () => { if (!closed) await app.close(); await db.close(); });
  for (const method of ['GET', 'POST']) {
    const response = await fetch(app.url + '/schedules', { method, headers: { authorization: `Bearer ${apiToken}` } });
    assert.equal(response.status, 404);
  }
  await app.close();
  const origin = 'https://app.example.invalid';
  const iss = 'https://team.cloudflareaccess.com';
  const email = 'owner@example.invalid';
  const settings = authFromEnv({ BROWSER_ISSUER: iss, BROWSER_AUDIENCE: 'app', BROWSER_OWNER_EMAIL: email, BROWSER_ORIGIN: origin });
  const keys = await generateKeyPair('RS256');
  const assertion = await new SignJWT({ iss, aud: ['app'], email, type: 'app', jti: crypto.randomUUID() })
    .setProtectedHeader({ alg: 'RS256', kid: 'fixture' }).setNotBefore('0s').setExpirationTime('1m').sign(keys.privateKey);
  const send = fetch;
  t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
    if (url === db.url + '/v1/storage') return send(url, init);
    assert.equal(String(url), iss + '/cdn-cgi/access/certs');
    return Response.json({ keys: [{ ...await exportJWK(keys.publicKey), kid: 'fixture' }] });
  });
  let now = due - 100;
  t.mock.method(Date, 'now', () => now);
  app = await startRunner(db.url, token, settings);
  const req = request(app.url + '/schedules', { method: 'POST',
    headers: { host: 'app.example.invalid', origin, 'cf-access-jwt-assertion': assertion } });
  req.end(JSON.stringify(command()));
  const [response] = await once(req, 'response');
  response.resume();
  assert.equal(response.statusCode, 200);
  now = due;
  await t.waitFor(async () => {
    const get = request(app.url + '/schedules', { headers: { host: 'app.example.invalid', 'cf-access-jwt-assertion': assertion } });
    get.end();
    const [result] = await once(get, 'response');
    let body = '';
    for await (const chunk of result) body += chunk;
    assert.equal(JSON.parse(body).deliveries[0]?.status, 'delivered');
  });
  await app.close();
  closed = true;
  const reader = await connect(db.url, token);
  assert.equal((await reader.scanSubmissions({}, 1, undefined, context)).items.length, 0);
  await reader.close(context);
});
