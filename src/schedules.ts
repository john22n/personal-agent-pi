import { BACKGROUND_CONTEXT as context } from '@earendil-works/chord/context';
import {
  defineDoc, defineExtension, defineSignal, defineTask, ROOT_CONVERSATION_ID, type Harness, type TaskId,
} from '@earendil-works/pi-durable';
import { bool, compile, int, obj, oneOf, opt, str } from '@earendil-works/pi-schema';
import { Temporal } from '@js-temporal/polyfill';
import { createHash } from 'node:crypto';
import { readFeeds } from './brief-feeds.ts';
import { type CommandReceipts, findReceipt, recordReceipt } from './command-receipts.ts';
import { localDay, resolveTime } from './schedule-time.ts';
import type { Brief, Delivery, Schedule, Schedules } from './schedule-types.ts';
import { HttpError, uuidV4 } from './http.ts';
import { validTitle, workspace } from './workspace.ts';

const uuid = str({ pattern: uuidV4.source });
const preference = str({ maxLength: 80 });
const validCommand = compile(obj({
  commandId: uuid, cancel: opt(bool()),
  record: obj({
    id: uuid, revision: int({ minimum: 0, exclusiveMaximum: Number.MAX_SAFE_INTEGER }),
    title: str(), kind: oneOf(['reminder', 'brief']), date: str(), time: str(), zone: str({ maxLength: 100 }),
    daily: bool(), preferences: opt(obj({ city: preference, nba: preference, nfl: preference })),
  }),
})).check;

const replaced = defineSignal({ name: 'owner.schedule.replaced', version: 1, schema: bool() });
type Active = { taskId: TaskId; due?: number; attempts: number };
const schedules = defineDoc<Schedules & { tasks: Record<string, Active> }>({
  kind: 'owner.schedules', version: 1, scope: 'session',
  initial: () => ({ records: [], deliveries: [], tasks: {} }),
  checkpointWhen: (_, __, info) => info.deltasSinceBase >= 31,
});

const receipts = defineDoc<CommandReceipts<{ saved: Schedule }>>({
  kind: 'owner.schedules.receipts', version: 1, scope: 'session',
  initial: () => ({ next: 0, entries: [] }),
  checkpointWhen: (_, __, info) => info.deltasSinceBase >= 31,
});

export async function readSchedules(harness: Harness): Promise<Schedules> {
  const { records, deliveries } = await harness.snapshot(schedules, context) ?? schedules.definition.initial();
  return { records, deliveries };
}

const done = { status: 'terminal', outcome: { status: 'completed', result: null } } as const;
type ReadChat = () => Promise<{ runs: { decision?: { id: string; title: string } }[] }>;

function occurrence(rule: Schedule, first: number, now: number) {
  if (!rule.daily) return { due: first, missed: 0, next: null };
  const day = Temporal.PlainDate.from(localDay(first, rule.zone));
  const today = Temporal.PlainDate.from(localDay(now, rule.zone));
  const at = (date: Temporal.PlainDate) => resolveTime(date.toString(), rule.time, rule.zone);
  const latest = at(today) <= now ? today : today.subtract({ days: 1 });
  // Bound catch-up even for a very old start date. A brief is a snapshot, not a backlog.
  const keep = rule.kind === 'brief' ? 1 : 16;
  const missed = Math.max(0, day.until(latest).days + 1 - keep);
  const date = day.add({ days: missed });
  return { due: missed ? at(date) : first, missed, next: at(date.add({ days: 1 })) };
}

function recordDelivery(deliveries: Delivery[], delivery: Delivery) {
  const retry = deliveries.findIndex(d => d.scheduleId === delivery.scheduleId && d.status === 'retry');
  if (retry !== -1) deliveries[retry] = delivery;
  else if (deliveries.length < 32) deliveries.push(delivery);
  else {
    // Replace in place to keep deltas small; at most 16 active schedules can be retrying.
    let oldest = -1;
    for (const [i, d] of deliveries.entries()) {
      if (d.status !== 'retry' && (oldest < 0 || d.due < deliveries[oldest].due)) oldest = i;
    }
    deliveries[oldest] = delivery;
  }
}

function deliveryTask(readChat?: ReadChat) {
  return defineTask<{ id: string; revision: number }, { phase: 'deliver' }, null>({
    name: 'owner.schedule', version: 1, initial: () => ({ phase: 'deliver' }),
    phases: {
      async deliver({ input, state }, api, ctx) {
        const snapshot = await api.snapshot(schedules, ctx);
        const rule = snapshot?.records.find(r => r.id === input.id);
        if (!snapshot || !rule || rule.revision !== input.revision || rule.next === null) return api.commit(() => done, ctx);
        const now = api.now();
        const sleep = (until: number) => ({
          status: 'sleeping' as const, until, checkpoint: state.checkpoint, signals: [replaced.key(String(until))],
        });
        const first = rule.next;
        if (now < first) return api.commit(() => sleep(first), ctx);
        const { due, missed, next } = occurrence(rule, first, now);
        const active = snapshot.tasks[rule.id];
        const prior = active.due === due ? active.attempts : 0;
        const attempts = Math.min(prior + 1, 3);
        let brief: Brief | undefined;
        if (rule.kind === 'brief' && prior < 3) {
          // Consume the attempt before reading sources, including across a crash mid-read.
          let reserved = false;
          await api.commit(async tx => {
            const { tasks } = await tx.doc(schedules);
            if (tasks[rule.id]?.taskId !== api.taskId) return done;
            tasks[rule.id] = { taskId: api.taskId, due, attempts };
            reserved = true;
          }, ctx);
          if (!reserved) return;
          try {
            if (!readChat) throw new Error('Schedule sources unavailable');
            const pending = (await readChat()).runs.find(run => run.decision)?.decision;
            const tasks = (await api.snapshot(workspace, ctx))?.tasks ?? [];
            const today = localDay(now, rule.zone);
            const { preferences } = rule;
            const feeds = preferences ? await readFeeds(preferences, rule.zone, now).catch(() => ({})) : {};
            brief = {
              at: now, approval: pending ? { id: pending.id, title: pending.title } : null,
              ...(preferences && { preferences }),
              // Leave room for the full checkpoint even with 32 retained briefs.
              feeds: Buffer.byteLength(JSON.stringify(feeds)) <= 4096 ? feeds : {},
              tasks: tasks.filter(t => t.status === 'open' && t.due && t.due <= today)
                .slice(0, 10).map(({ id, title, due }) => ({ id, title, due })),
            };
          } catch {
            api.signal.throwIfAborted();
          }
        }
        // Recheck after reading sources. Cancellation or an edit in flight wins over this stale invocation.
        await api.commit(async tx => {
          const doc = await tx.doc(schedules);
          const current = doc.records.find(r => r.id === input.id);
          if (!current || current.revision !== input.revision || current.next !== rule.next) return done;
          const at = api.now();
          const delivery: Delivery = {
            id: `${rule.id}:${rule.revision}:${due}`, scheduleId: rule.id, title: rule.title, kind: rule.kind, zone: rule.zone,
            due, attempts, status: 'failed', late: at - due >= 60000 || missed > 0, missed,
          };
          if (brief || rule.kind === 'reminder') {
            delivery.status = 'delivered';
            delivery.deliveredAt = at;
            if (brief) delivery.brief = brief;
          } else if (attempts < 3) {
            delivery.status = 'retry';
            delivery.retryAt = at + attempts * 60000;
          }
          recordDelivery(doc.deliveries, delivery);
          if (delivery.retryAt) return sleep(delivery.retryAt);
          current.next = next;
          if (next !== null) return sleep(next);
          delete doc.tasks[rule.id];
          return done;
        }, ctx);
      },
    },
    async abort(_, api, ctx) {
      await api.commit(() => ({ status: 'terminal', outcome: { status: 'aborted' } }), ctx);
    },
  });
}

export function scheduleExtension(readChat: ReadChat) {
  return defineExtension({ name: 'owner.schedules.v1', tasks: [deliveryTask(readChat)] });
}

export async function saveSchedule(harness: Harness, input: unknown): Promise<Schedule | Response> {
  if (!validCommand(input)) throw new HttpError(400);
  const { record, commandId, cancel = false } = input;
  const next = resolveTime(record.date, record.time, record.zone);
  if (!Number.isFinite(next) || !validTitle(record.title) ||
      (record.kind === 'brief' ? !record.daily : record.preferences !== undefined)) throw new HttpError(400);
  const digest = createHash('sha256').update(JSON.stringify({ record, cancel }, [
    'record', 'cancel', ...Object.keys(record).sort(), 'city', 'nba', 'nfl',
  ])).digest('hex');
  return harness.commit(async tx => {
    const recent = await tx.doc(receipts);
    const prior = findReceipt(recent, commandId, digest);
    if (prior) return { ...prior.saved, ...(prior.saved.preferences && { preferences: { ...prior.saved.preferences } }) };
    const doc = await tx.doc(schedules);
    const index = doc.records.findIndex(r => r.id === record.id);
    const current = doc.records[index];
    if (!current && (record.revision !== 0 || cancel)) throw new HttpError(400);
    if (current && current.revision !== record.revision) return Response.json({ current }, { status: 409 });
    if (!cancel && next <= Date.now()) throw new HttpError(400);
    if ((!current && doc.records.length >= 128) ||
        (!cancel && !doc.tasks[record.id] && Object.keys(doc.tasks).length >= 16)) throw new HttpError(429);
    const saved = { ...record, next: cancel ? null : next, revision: record.revision + 1, cancelled: cancel };
    const { id, revision } = saved;
    if (doc.tasks[id]) {
      const retry = doc.deliveries.findIndex(d => d.scheduleId === id && d.status === 'retry');
      const until = doc.deliveries[retry]?.retryAt ?? current.next;
      if (retry !== -1) doc.deliveries.splice(retry, 1);
      await tx.signal(doc.tasks[id].taskId, replaced, String(until), true);
    }
    doc.records[current ? index : doc.records.length] = saved;
    if (cancel) delete doc.tasks[id];
    else {
      const taskId = await tx.createTask(deliveryTask(), { id, revision }, {
        ownership: { kind: 'conversation' }, background: true, conversationId: ROOT_CONVERSATION_ID,
      });
      doc.tasks[id] = { taskId, attempts: 0 };
    }
    recordReceipt(recent, { commandId, digest, saved });
    return saved;
  }, context);
}
