import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import {
  defineDoc,
  defineDocFamily,
  defineExtension,
  defineSignal,
  defineTask,
  ROOT_CONVERSATION_ID,
  type Harness,
  type TaskId,
} from "@earendil-works/pi-durable";
import { bool, compile, int, obj, opt, str } from "@earendil-works/pi-schema";
import { Temporal } from "@js-temporal/polyfill";
import { createHash } from "node:crypto";
import { readFeeds } from "./brief-feeds.ts";
import {
  type CommandReceipts,
  findReceipt,
  recordReceipt,
} from "./command-receipts.ts";
import {
  localDay,
  type ReportingWindow,
  resolveTime,
} from "./schedule-time.ts";
import { ruleFields, validScheduleRule } from "./schedule-rule.ts";
import type { Brief, Delivery, Schedule, Schedules } from "./schedule-types.ts";
import { HttpError, uuidV4 } from "./http.ts";
import { workspace } from "./workspace.ts";

const uuid = str({ pattern: uuidV4.source });
const validCommand = compile(
  obj({
    commandId: uuid,
    cancel: opt(bool()),
    next: opt(int()),
    record: obj({
      ...ruleFields,
      id: uuid,
      revision: int({ minimum: 0, exclusiveMaximum: Number.MAX_SAFE_INTEGER }),
    }),
  })
).check;

const replaced = defineSignal({
  name: "owner.schedule.replaced",
  version: 1,
  schema: bool(),
});
type Active = { taskId: TaskId; due?: number; attempts: number };
type ScheduleState = Schedules & {
  tasks: Record<string, Active>;
  supersededRetries?: number[];
  omittedRetryThrough?: number;
};
const schedules = defineDoc<ScheduleState>({
  kind: "owner.schedules",
  version: 1,
  scope: "session",
  initial: () => ({ records: [], deliveries: [], tasks: {} }),
  checkpointWhen: (_, __, info) => info.deltasSinceBase >= 31,
});

const receipts = defineDoc<CommandReceipts<{ saved: Schedule }>>({
  kind: "owner.schedules.receipts",
  version: 1,
  scope: "session",
  initial: () => ({ next: 0, entries: [] }),
  checkpointWhen: (_, __, info) => info.deltasSinceBase >= 31,
});

// Independent of bounded rules and receipts: a reclaimed ID must never become a new schedule.
// No deadline-based expiry: edits can move the deadline earlier than an old create command.
const retired = defineDocFamily<{ used: boolean }, null>({
  kind: "owner.schedules.retired",
  version: 1,
  scope: "session",
  family: true,
  initial: () => ({ used: false }),
  checkpointWhen: () => true,
});

const history = defineDocFamily<{ deliveries: Delivery[] }, null>({
  kind: "owner.schedules.history",
  version: 1,
  scope: "session",
  family: true,
  initial: () => ({ deliveries: [] }),
  checkpointWhen: () => true,
});

export async function readSchedules(
  harness: Harness,
  page = 0
): Promise<Schedules> {
  const { records, deliveries, pages } =
    (await harness.snapshot(schedules, context)) ??
    schedules.definition.initial();
  if (!page) return { records, deliveries, ...(pages && { pages }) };
  if (!pages || page > pages) throw new HttpError(404);
  const archived = await harness.snapshot(history, String(page), context);
  if (!archived) throw new HttpError(503);
  return { records, deliveries: archived.deliveries, pages };
}

/**
 * Starts are caller-supplied owner-local boundaries in epoch milliseconds, inclusive through now.
 * Retries are consumed attempts beyond the first, not additional logical jobs or future attempts.
 * Partial outcome totals are lower bounds; pending/unresolved come from all bounded live rules.
 * This reader neither migrates nor prunes existing persisted history.
 */
export async function readJobMetrics(
  harness: Harness,
  { todayStart, windowStart, now }: ReportingWindow
) {
  const {
    records,
    deliveries,
    pages = 0,
    tasks,
    supersededRetries = [],
    omittedRetryThrough,
  } = (await harness.snapshot(schedules, context)) ??
  schedules.definition.initial();
  const today = { delivered: 0, failed: 0, retries: 0, pending: 0 };
  const last7Days = { delivered: 0, failed: 0, retries: 0, pending: 0 };
  // Pages are ordered by settlement, not due time: old backlog can settle after newer jobs.
  // Never infer complete coverage from an old date, or scan an unbounded history.
  const pageLimit = 16;
  let partial =
    pages > pageLimit ||
    (omittedRetryThrough !== undefined && omittedRetryThrough >= windowStart);
  const periods = [
    [todayStart, today],
    [windowStart, last7Days],
  ] as const;
  function countAttempts(
    due: number,
    retries: number,
    status?: Delivery["status"]
  ) {
    if (due > now) return;
    for (const [start, counts] of periods) {
      if (due < start) continue;
      counts.retries += retries;
      if (status && status !== "retry") counts[status]++;
    }
  }
  for (const due of supersededRetries) countAttempts(due, 1);
  const results = [...deliveries];
  for (let page = pages; page > Math.max(0, pages - pageLimit); page--) {
    const archived = await harness.snapshot(history, String(page), context);
    if (archived) results.push(...archived.deliveries);
    else partial = true;
  }
  let unresolved = 0;
  for (const delivery of results)
    countAttempts(
      delivery.due,
      Math.max(0, delivery.attempts - 1),
      delivery.status
    );
  for (const rule of records) {
    if (rule.cancelled || rule.next === null || rule.next > now) continue;
    const active = tasks[rule.id];
    if (
      active?.due !== undefined &&
      active.due >= rule.next &&
      active.due <= now
    ) {
      const id = deliveryId(rule, active.due);
      const prior = deliveries.find((d) => d.id === id);
      // An attempt is consumed before source reads, even if it crashes before a delivery update.
      const retries = Math.max(
        0,
        active.attempts - Math.max(1, prior?.attempts ?? 0)
      );
      countAttempts(active.due, retries);
    }
    const first = rule.next;
    const latest = latestOccurrence(rule, first, now).due;
    // A started brief keeps its logical due time until the runner settles or supersedes it.
    const pendingDue =
      active?.due !== undefined && active.due >= first
        ? active.due
        : (deliveries[retryIndex(deliveries, rule.id)]?.due ?? latest);
    const pendingSince = (start: number) => {
      if (!rule.daily || rule.kind === "brief")
        return pendingDue >= start && pendingDue <= now ? 1 : 0;
      const from = Math.max(first, start);
      if (from > latest) return 0;
      let day = Temporal.PlainDate.from(localDay(from, rule.zone));
      if (resolveTime(day.toString(), rule.time, rule.zone) < from)
        day = day.add({ days: 1 });
      // Calendar arithmetic counts even years of reminder backlog without enumerating days.
      return Math.max(
        0,
        day.until(Temporal.PlainDate.from(localDay(latest, rule.zone))).days + 1
      );
    };
    unresolved += pendingSince(first);
    for (const [start, counts] of periods)
      counts.pending += pendingSince(start);
  }
  return { today, last7Days, unresolved, partial };
}

const done = {
  status: "terminal",
  outcome: { status: "completed", result: null },
} as const;
type ReadChat = () => Promise<{
  runs: { decision?: { id: string; title: string } }[];
}>;

function occurrence(rule: Schedule, first: number, now: number) {
  // Deliver reminders one at a time; briefs only need the latest snapshot.
  if (rule.daily && rule.kind === "reminder") {
    const tomorrow = Temporal.PlainDate.from(localDay(first, rule.zone)).add({
      days: 1,
    });
    return {
      due: first,
      missed: 0,
      next: resolveTime(tomorrow.toString(), rule.time, rule.zone),
    };
  }
  return latestOccurrence(rule, first, now);
}

function latestOccurrence(rule: Schedule, first: number, now: number) {
  if (!rule.daily) return { due: first, missed: 0, next: null };
  const day = Temporal.PlainDate.from(localDay(first, rule.zone));
  const at = (date: Temporal.PlainDate) =>
    resolveTime(date.toString(), rule.time, rule.zone);
  const today = Temporal.PlainDate.from(localDay(now, rule.zone));
  const latest = at(today) <= now ? today : today.subtract({ days: 1 });
  const missed = Math.max(0, day.until(latest).days);
  const date = day.add({ days: missed });
  return {
    due: missed ? at(date) : first,
    missed,
    next: at(date.add({ days: 1 })),
  };
}

function deliveryId(rule: Schedule, due: number) {
  return `${rule.id}:${rule.revision}:${due}`;
}

function retryIndex(deliveries: Delivery[], id: string) {
  return deliveries.findIndex(
    (d) => d.scheduleId === id && d.status === "retry"
  );
}

// A replaced occurrence has no outcome. Keep only its consumed retry dates, including
// the reservation for an in-flight read. A settled daily task still holds its old due.
function supersede(doc: ScheduleState, rule: Schedule) {
  const index = retryIndex(doc.deliveries, rule.id);
  const retry = index === -1 ? undefined : doc.deliveries.splice(index, 1)[0];
  const active = doc.tasks[rule.id];
  const due = active.due ?? retry?.due;
  if (due !== undefined && rule.next !== null && due >= rule.next) {
    const attempts = Math.max(active.attempts, retry?.attempts ?? 0);
    for (let n = 1; n < attempts; n++) {
      doc.supersededRetries ??= [];
      doc.supersededRetries.push(due);
      if (doc.supersededRetries.length > 256) {
        doc.omittedRetryThrough = Math.max(
          doc.omittedRetryThrough ?? 0,
          doc.supersededRetries.shift()!
        );
      }
    }
  }
  return retry?.retryAt ?? rule.next;
}

function deliveryTask(readChat?: ReadChat, resumedAt?: () => number) {
  return defineTask<
    { id: string; revision: number },
    { phase: "deliver" },
    null
  >({
    name: "owner.schedule",
    version: 1,
    initial: () => ({ phase: "deliver" }),
    phases: {
      async deliver({ input, state }, api, ctx) {
        const snapshot = await api.snapshot(schedules, ctx);
        const rule = snapshot?.records.find((r) => r.id === input.id);
        if (
          !snapshot ||
          !rule ||
          rule.revision !== input.revision ||
          rule.next === null
        )
          return api.commit(() => done, ctx);
        const now = api.now();
        const sleep = (until: number) => ({
          status: "sleeping" as const,
          until,
          checkpoint: state.checkpoint,
          signals: [replaced.key(String(until))],
        });
        const first = rule.next;
        if (now < first) return api.commit(() => sleep(first), ctx);
        const { due, missed, next } = occurrence(rule, first, now);
        const active = snapshot.tasks[rule.id];
        const prior = active.due === due ? active.attempts : 0;
        const attempts = Math.min(prior + 1, 3);
        let brief: Brief | undefined;
        if (rule.kind === "brief" && prior < 3) {
          // Consume the attempt before reading sources, including across a crash mid-read.
          let reserved = false;
          await api.commit(async (tx) => {
            const doc = await tx.doc(schedules);
            if (doc.tasks[rule.id]?.taskId !== api.taskId) return done;
            if (doc.tasks[rule.id].due !== due) supersede(doc, rule);
            doc.tasks[rule.id] = { taskId: api.taskId, due, attempts };
            reserved = true;
          }, ctx);
          if (!reserved) return;
          try {
            if (!readChat) throw new Error("Schedule sources unavailable");
            const pending = (await readChat()).runs.find(
              (run) => run.decision
            )?.decision;
            const tasks = (await api.snapshot(workspace, ctx))?.tasks ?? [];
            const today = localDay(now, rule.zone);
            const { preferences } = rule;
            const feeds = preferences
              ? await readFeeds(preferences, rule.zone, now).catch(() => ({}))
              : {};
            brief = {
              at: now,
              approval: pending
                ? { id: pending.id, title: pending.title }
                : null,
              ...(preferences && { preferences }),
              feeds,
              tasks: tasks
                .filter((t) => t.status === "open" && t.due && t.due <= today)
                .slice(0, 10)
                .map(({ id, title, due }) => ({ id, title, due })),
            };
          } catch {
            api.signal.throwIfAborted();
          }
        }
        // Recheck after reading sources. Cancellation or an edit in flight wins over this stale invocation.
        await api.commit(async (tx) => {
          const doc = await tx.doc(schedules);
          const current = doc.records.find((r) => r.id === input.id);
          if (
            !current ||
            current.revision !== input.revision ||
            current.next !== rule.next
          )
            return done;
          const at = api.now();
          const delivery: Delivery = {
            id: deliveryId(rule, due),
            scheduleId: rule.id,
            title: rule.title,
            kind: rule.kind,
            zone: rule.zone,
            due,
            attempts,
            status: "failed",
            late: (resumedAt?.() ?? 0) > due || at - due >= 60000 || missed > 0,
            missed,
          };
          if (brief || rule.kind === "reminder") {
            delivery.status = "delivered";
            delivery.deliveredAt = at;
            if (brief) delivery.brief = brief;
          } else if (attempts < 3) {
            delivery.status = "retry";
            delivery.retryAt = at + attempts * 60000;
          }
          const retry = retryIndex(doc.deliveries, rule.id);
          if (retry !== -1) doc.deliveries[retry] = delivery;
          else doc.deliveries.push(delivery);
          if (doc.deliveries.length > 32) {
            // At most 16 retries can be pending. Freeze the oldest 16 settled results atomically.
            const batch = doc.deliveries
              .filter((d) => d.status !== "retry")
              .slice(0, 16);
            const ids = new Set(batch.map((d) => d.id));
            doc.pages = (doc.pages ?? 0) + 1;
            (await tx.doc(history, String(doc.pages), null)).deliveries = batch;
            doc.deliveries = doc.deliveries.filter((d) => !ids.has(d.id));
          }
          if (delivery.retryAt) return sleep(delivery.retryAt);
          current.next = next;
          if (next !== null) return sleep(next);
          delete doc.tasks[rule.id];
          return done;
        }, ctx);
      },
    },
    async abort(_, api, ctx) {
      await api.commit(
        () => ({ status: "terminal", outcome: { status: "aborted" } }),
        ctx
      );
    },
  });
}

export function scheduleExtension(readChat: ReadChat) {
  let resumedAt: number;
  return {
    extension: defineExtension({
      name: "owner.schedules.v1",
      tasks: [deliveryTask(readChat, () => resumedAt)],
    }),
    resume(harness: Harness) {
      resumedAt = Date.now();
      harness.resume();
    },
  };
}

export async function saveSchedule(
  harness: Harness,
  input: unknown
): Promise<Schedule | Response> {
  if (!validCommand(input)) throw new HttpError(400);
  const { record, commandId, cancel = false } = input;
  if (!validScheduleRule(record, cancel)) throw new HttpError(400);
  const next = resolveTime(record.date, record.time, record.zone);
  const digest = createHash("sha256")
    .update(
      JSON.stringify({ record, cancel }, [
        "record",
        "cancel",
        ...Object.keys(record).sort(),
        "city",
        "nba",
        "nfl",
      ])
    )
    .digest("hex");
  return harness.commit(async (tx) => {
    const recent = await tx.doc(receipts);
    const prior = findReceipt(recent, commandId, digest);
    // On replay the persisted instant is authoritative, even after a timezone database update.
    if (!cancel && input.next !== (prior ? prior.saved.next : next))
      throw new HttpError(400);
    if (prior)
      return {
        ...prior.saved,
        ...(prior.saved.preferences && {
          preferences: { ...prior.saved.preferences },
        }),
      };
    const doc = await tx.doc(schedules);
    const index = doc.records.findIndex((r) => r.id === record.id);
    const current = doc.records[index];
    if (
      !current &&
      (record.revision !== 0 ||
        cancel ||
        (await tx.doc(retired, record.id, null)).used)
    )
      throw new HttpError(400);
    if (current && current.revision !== record.revision)
      return Response.json({ current }, { status: 409 });
    if (!cancel && next <= Date.now()) throw new HttpError(400);
    if (!cancel && !doc.tasks[record.id] && Object.keys(doc.tasks).length >= 16)
      throw new HttpError(429);
    if (!current && doc.records.length >= 128) {
      const inactive = doc.records.findIndex(
        (r) => r.next === null && !doc.tasks[r.id]
      );
      if (inactive === -1) throw new HttpError(429);
      // Also guards rules persisted before the per-ID document family existed.
      (await tx.doc(retired, doc.records[inactive].id, null)).used = true;
      doc.records.splice(inactive, 1);
    }
    const saved = {
      ...record,
      next: cancel ? null : next,
      revision: record.revision + 1,
      cancelled: cancel,
    };
    const { id, revision } = saved;
    if (doc.tasks[id]) {
      const until = supersede(doc, current);
      await tx.signal(doc.tasks[id].taskId, replaced, String(until), true);
    }
    doc.records[current ? index : doc.records.length] = saved;
    if (cancel) delete doc.tasks[id];
    else {
      const taskId = await tx.createTask(
        deliveryTask(),
        { id, revision },
        {
          ownership: { kind: "conversation" },
          background: true,
          conversationId: ROOT_CONVERSATION_ID,
        }
      );
      doc.tasks[id] = { taskId, attempts: 0 };
    }
    recordReceipt(recent, { commandId, digest, saved });
    return saved;
  }, context);
}
