import assert from "node:assert/strict";
import { once } from "node:events";
import { request } from "node:http";
import test, { type TestContext } from "node:test";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai/models";
import {
  createRegistry,
  defineDoc,
  defineDocFamily,
  Harness,
} from "@earendil-works/pi-durable";
import { exportJWK, generateKeyPair, SignJWT } from "jose";
import { authFromEnv } from "../src/access.ts";
import { connect } from "../src/remote.ts";
import { startRunner } from "../src/runner.ts";
import {
  readJobMetrics,
  readSchedules,
  saveSchedule,
  scheduleExtension,
} from "../src/schedules.ts";
import type { Delivery, Rule, Schedules } from "../src/schedule-types.ts";
import { resolveTime } from "../src/schedule-time.ts";
import { saveWorkspace } from "../src/workspace.ts";
import { startStorage } from "./backend.ts";

const due = Date.parse("2027-03-13T14:00Z");
const period = { todayStart: due, windowStart: due - 6 * 86400000, now: due };
function command(overrides: Partial<Rule> = {}) {
  const record: Rule = {
    id: crypto.randomUUID(),
    revision: 0,
    title: "Check notes",
    kind: "reminder",
    date: "2027-03-13",
    time: "09:00",
    zone: "America/New_York",
    daily: false,
    ...overrides,
  };
  return {
    commandId: crypto.randomUUID(),
    record,
    next: resolveTime(record.date, record.time, record.zone),
  };
}

async function setup(
  t: TestContext,
  readChat: Parameters<typeof scheduleExtension>[0] = async () => ({ runs: [] })
) {
  const token = crypto.randomUUID();
  const db = await startStorage(":memory:", token);
  let harness: Harness;
  let clock = due - 60000;
  t.mock.method(Date, "now", () => clock);
  t.after(async () => {
    await harness.close(context);
    await db.close();
  });
  async function open(now: number, resumeAt = now) {
    await harness?.close(context);
    clock = now;
    const registry = createRegistry();
    const scheduler = scheduleExtension(readChat);
    registry.install(scheduler.extension);
    harness = await Harness.open(
      await connect(db.url, token, {}),
      {
        models: createModels(),
        registry,
      },
      context
    );
    await harness.root(context);
    clock = resumeAt;
    scheduler.resume(harness);
    return harness;
  }
  return { harness: await open(due - 60000), open };
}

// Pre-metrics durable documents must remain readable without a migration or a rewrite.
async function seedJobHistory(
  harness: Harness,
  value: Schedules,
  pages: Delivery[][] = []
) {
  const persisted = defineDoc<Schedules & { tasks: Record<string, never> }>({
    kind: "owner.schedules",
    version: 1,
    scope: "session",
    initial: () => ({ records: [], deliveries: [], tasks: {} }),
    checkpointWhen: () => true,
  });
  const archived = defineDocFamily<{ deliveries: Delivery[] }, null>({
    kind: "owner.schedules.history",
    version: 1,
    scope: "session",
    family: true,
    initial: () => ({ deliveries: [] }),
    checkpointWhen: () => true,
  });
  await harness.commit(async (tx) => {
    Object.assign(await tx.doc(persisted), value);
    for (let i = 0; i < pages.length; i++) {
      (await tx.doc(archived, String(i + 1), null)).deliveries = pages[i];
    }
  }, context);
}

function job(due: number, status: Delivery["status"], attempts = 1): Delivery {
  return {
    id: crypto.randomUUID(),
    scheduleId: crypto.randomUUID(),
    title: "Synthetic job",
    kind: "reminder",
    zone: "UTC",
    due,
    attempts,
    status,
    late: true,
    missed: 0,
    ...(status === "delivered" && { deliveredAt: due + 86400000 }),
  };
}

test("job metrics preserve legacy history and separate asymmetric logical outcomes from retries by due time", async (t) => {
  const { harness } = await setup(t);
  const todayStart = Date.parse("2027-03-13T00:00Z");
  const windowStart = Date.parse("2027-03-07T00:00Z");
  const archived = [
    job(windowStart - 1, "delivered", 3),
    job(windowStart, "delivered", 2),
    job(todayStart - 1, "failed", 3),
    job(todayStart, "delivered"),
  ];
  const current = [
    job(due, "failed", 2),
    job(due, "delivered", 3),
    job(due + 1, "delivered", 3),
  ];
  await seedJobHistory(
    harness,
    { records: [], deliveries: current, pages: 1 },
    [archived]
  );
  assert.deepEqual(
    await readJobMetrics(harness, { todayStart, windowStart, now: due }),
    {
      today: { delivered: 2, failed: 1, retries: 3, pending: 0 },
      last7Days: { delivered: 3, failed: 2, retries: 6, pending: 0 },
      unresolved: 0,
      partial: false,
    }
  );
  assert.deepEqual((await readSchedules(harness)).deliveries, current);
  assert.deepEqual((await readSchedules(harness, 1)).deliveries, archived);
});

test("job metrics bound history reads and mark partial without assuming settlement order is due order", async (t) => {
  const { harness } = await setup(t);
  const omitted = [job(due, "failed", 3)];
  const pages = [
    omitted,
    ...Array.from({ length: 15 }, () => [job(due, "delivered")]),
    [job(due - 30 * 86400000, "delivered", 3)],
  ];
  const old = command({ date: "2027-03-01" });
  await seedJobHistory(
    harness,
    {
      records: [{ ...old.record, next: old.next, cancelled: false }],
      deliveries: [job(due, "failed", 2)],
      pages: 17,
    },
    pages
  );
  assert.deepEqual(await readJobMetrics(harness, period), {
    today: { delivered: 15, failed: 1, retries: 1, pending: 0 },
    last7Days: { delivered: 15, failed: 1, retries: 1, pending: 0 },
    unresolved: 1,
    partial: true,
  });
  assert.deepEqual((await readSchedules(harness, 1)).deliveries, omitted);
});

test("job metrics mark missing legacy history partial instead of claiming complete zero outcomes", async (t) => {
  const { harness } = await setup(t);
  await seedJobHistory(harness, { records: [], deliveries: [], pages: 3 }, [
    [job(due, "delivered")],
  ]);
  assert.deepEqual(await readJobMetrics(harness, period), {
    today: { delivered: 1, failed: 0, retries: 0, pending: 0 },
    last7Days: { delivered: 1, failed: 0, retries: 0, pending: 0 },
    unresolved: 0,
    partial: true,
  });
});

test("job metrics return complete zeros before schedules have been persisted", async (t) => {
  const { harness } = await setup(t);
  assert.deepEqual(await readJobMetrics(harness, period), {
    today: { delivered: 0, failed: 0, retries: 0, pending: 0 },
    last7Days: { delivered: 0, failed: 0, retries: 0, pending: 0 },
    unresolved: 0,
    partial: false,
  });
});

test("job metrics include old unresolved work and count daily reminder backlog but coalesce briefs across DST", async (t) => {
  const { harness } = await setup(t);
  const reminder = command({ date: "2027-03-06", daily: true });
  const brief = command({ date: "2027-03-01", daily: true, kind: "brief" });
  const old = command({ date: "2027-03-01" });
  const future = command({ date: "2027-03-16" });
  await seedJobHistory(harness, {
    records: [reminder, brief, old, future]
      .map((input) => ({ ...input.record, next: input.next, cancelled: false }))
      .concat([
        {
          ...old.record,
          id: crypto.randomUUID(),
          next: old.next,
          cancelled: true,
        },
      ]),
    deliveries: [],
  });
  assert.deepEqual(
    await readJobMetrics(harness, {
      todayStart: Date.parse("2027-03-15T04:00Z"),
      windowStart: Date.parse("2027-03-09T14:00Z"),
      now: Date.parse("2027-03-15T13:00Z"),
    }),
    {
      today: { delivered: 0, failed: 0, retries: 0, pending: 2 },
      last7Days: { delivered: 0, failed: 0, retries: 0, pending: 8 },
      unresolved: 12,
      partial: false,
    }
  );
});

test("job metrics keep an outstanding brief retry in its original due period across a long outage", async (t) => {
  const { harness } = await setup(t);
  const brief = command({ date: "2027-03-01", daily: true, kind: "brief" });
  const retry = {
    ...job(brief.next, "retry", 2),
    scheduleId: brief.record.id,
    kind: "brief" as const,
    retryAt: brief.next + 60000,
  };
  await seedJobHistory(harness, {
    records: [{ ...brief.record, next: brief.next, cancelled: false }],
    deliveries: [retry],
  });
  assert.deepEqual(await readJobMetrics(harness, period), {
    today: { delivered: 0, failed: 0, retries: 0, pending: 0 },
    last7Days: { delivered: 0, failed: 0, retries: 0, pending: 0 },
    unresolved: 1,
    partial: false,
  });
});

test("job metrics count due pending work inclusively without counting future schedules", async (t) => {
  const { harness } = await setup(t);
  await saveSchedule(harness, command());
  await saveSchedule(harness, command());
  await saveSchedule(harness, command({ date: "2027-03-14" }));
  assert.deepEqual(await readJobMetrics(harness, period), {
    today: { delivered: 0, failed: 0, retries: 0, pending: 2 },
    last7Days: { delivered: 0, failed: 0, retries: 0, pending: 2 },
    unresolved: 2,
    partial: false,
  });
  assert.deepEqual(
    await readJobMetrics(harness, { ...period, todayStart: due + 1 }),
    {
      today: { delivered: 0, failed: 0, retries: 0, pending: 0 },
      last7Days: { delivered: 0, failed: 0, retries: 0, pending: 2 },
      unresolved: 2,
      partial: false,
    }
  );
});

test("job metrics count a reserved retry while in flight and one logical success after it settles", async (t) => {
  const started = Promise.withResolvers<void>();
  const finish = Promise.withResolvers<{ runs: [] }>();
  let attempts = 0;
  const { harness, open } = await setup(t, () => {
    if (++attempts === 1) throw new Error("Unavailable");
    started.resolve();
    return finish.promise;
  });
  await saveSchedule(harness, command({ kind: "brief", daily: true }));
  const first = await open(due);
  await t.waitFor(async () =>
    assert.equal((await readSchedules(first)).deliveries[0]?.status, "retry")
  );
  const retryAt = (await readSchedules(first)).deliveries[0].retryAt!;
  const second = await open(retryAt);
  await started.promise;
  try {
    assert.deepEqual(
      await readJobMetrics(second, {
        todayStart: due + 1,
        windowStart: due,
        now: retryAt,
      }),
      {
        today: { delivered: 0, failed: 0, retries: 0, pending: 0 },
        last7Days: { delivered: 0, failed: 0, retries: 1, pending: 1 },
        unresolved: 1,
        partial: false,
      }
    );
  } finally {
    finish.resolve({ runs: [] });
  }
  await t.waitFor(async () =>
    assert.equal(
      (await readSchedules(second)).deliveries[0]?.status,
      "delivered"
    )
  );
  assert.deepEqual(
    await readJobMetrics(second, {
      todayStart: due + 1,
      windowStart: due,
      now: retryAt,
    }),
    {
      today: { delivered: 0, failed: 0, retries: 0, pending: 0 },
      last7Days: { delivered: 1, failed: 0, retries: 1, pending: 0 },
      unresolved: 0,
      partial: false,
    }
  );
});

for (const action of ["cancel", "edit", "rollover"]) {
  test(`job metrics retain consumed retries after brief ${action} and restart`, async (t) => {
    const { harness, open } = await setup(t, async () => {
      throw new Error("Unavailable");
    });
    const input = command({ kind: "brief", daily: true });
    await saveSchedule(harness, input);
    const first = await open(due);
    await t.waitFor(async () =>
      assert.equal((await readSchedules(first)).deliveries[0]?.attempts, 1)
    );
    const second = await open(
      (await readSchedules(first)).deliveries[0].retryAt!
    );
    await t.waitFor(async () =>
      assert.equal((await readSchedules(second)).deliveries[0]?.attempts, 2)
    );
    if (action !== "rollover") {
      await saveSchedule(second, {
        ...command({ ...input.record, revision: 1, date: "2027-03-16" }),
        cancel: action === "cancel",
      });
    }
    const next = Date.parse("2027-03-14T13:00Z");
    const reopened = await open(next);
    if (action === "rollover")
      await t.waitFor(async () =>
        assert.equal((await readSchedules(reopened)).deliveries[0]?.due, next)
      );
    const pending = action === "rollover" ? 1 : 0;
    assert.deepEqual(
      await readJobMetrics(reopened, {
        todayStart: next,
        windowStart: due,
        now: next,
      }),
      {
        today: { delivered: 0, failed: 0, retries: 0, pending },
        last7Days: { delivered: 0, failed: 0, retries: 1, pending },
        unresolved: pending,
        partial: false,
      }
    );
  });
}

test("job metrics do not recount archived retry attempts when a recurring brief becomes due again", async (t) => {
  const { harness, open } = await setup(t, async () => {
    throw new Error("Unavailable");
  });
  await saveSchedule(harness, command({ kind: "brief", daily: true }));
  let current = harness;
  let now = due;
  for (let attempt = 1; attempt <= 3; attempt++) {
    current = await open(now);
    await t.waitFor(async () =>
      assert.equal(
        (await readSchedules(current)).deliveries[0]?.attempts,
        attempt
      )
    );
    now = (await readSchedules(current)).deliveries[0].retryAt ?? now;
  }
  const { records, deliveries } = await readSchedules(current);
  await seedJobHistory(current, { records, deliveries: [], pages: 1 }, [
    deliveries,
  ]);
  const next = Date.parse("2027-03-14T13:00Z");
  assert.deepEqual(
    await readJobMetrics(current, {
      todayStart: next,
      windowStart: due,
      now: next,
    }),
    {
      today: { delivered: 0, failed: 0, retries: 0, pending: 1 },
      last7Days: { delivered: 0, failed: 1, retries: 2, pending: 1 },
      unresolved: 1,
      partial: false,
    }
  );
});

test("overlapping saves and restart retries return one receipt; distinct reminders both survive downtime", async (t) => {
  const { harness, open } = await setup(t);
  const input = command();
  const saved = { ...input.record, revision: 1, next: due, cancelled: false };
  assert.deepEqual(
    await Promise.all([
      saveSchedule(harness, input),
      saveSchedule(harness, input),
    ]),
    [saved, saved]
  );
  await saveSchedule(harness, command());
  await t.waitFor(() => assert.equal(harness.wake().at, due));
  const reopened = await open(due - 1000, due + 59000);
  await t.waitFor(async () =>
    assert.equal((await readSchedules(reopened)).deliveries.length, 2)
  );
  const recovered = await open(due + 7200000);
  assert.deepEqual(await saveSchedule(recovered, input), saved);
  await assert.rejects(
    saveSchedule(recovered, { ...input, next: due + 3600000 }),
    { status: 400 }
  );
  const { records, deliveries } = await readSchedules(recovered);
  assert.equal(deliveries.length, 2);
  assert.equal(new Set(deliveries.map((d) => d.id)).size, 2);
  assert.ok(
    deliveries.every(
      (d) => d.late && d.status === "delivered" && d.attempts === 1
    )
  );
  assert.ok(records.every((r) => r.next === null));
});

test("edit supersedes a deadline, rejects stale revisions, and cancellation removes the wake", async (t) => {
  const { harness, open } = await setup(t);
  const input = command();
  await saveSchedule(harness, input);
  await t.waitFor(() => assert.equal(harness.wake().at, due));
  const edit = command({ ...input.record, revision: 1, time: "10:00" });
  await saveSchedule(harness, edit);
  await t.waitFor(() => assert.equal(harness.wake().at, due + 3600000));
  const stale = await saveSchedule(harness, command(edit.record));
  assert.ok(stale instanceof Response && stale.status === 409);
  await saveSchedule(harness, {
    ...command({ ...edit.record, revision: 2 }),
    cancel: true,
  });
  await t.waitFor(() => assert.deepEqual(harness.wake(), { active: false }));
  const reopened = await open(due + 7200000);
  assert.deepEqual(await readSchedules(reopened), {
    records: [{ ...edit.record, revision: 3, cancelled: true, next: null }],
    deliveries: [],
  });
});

test("invalid rules, changed retries and quota overflow leave owner records intact", async (t) => {
  const { harness } = await setup(t);
  const preferences = { city: "", nba: "", nfl: "" };
  for (const invalid of [
    null,
    { ...command(), next: due + 3600000 },
    { ...command(), next: undefined },
    command({
      kind: "brief",
      daily: true,
      preferences: { ...preferences, city: " A" },
    }),
    command({ zone: "Mars" }),
    command({ date: "2027-02-29" }),
    command({ time: "08:00" }),
    command({ kind: "brief" }),
    command({ preferences }),
    command({ title: " " }),
    command({
      kind: "brief",
      daily: true,
      preferences: { ...preferences, city: "x".repeat(81) },
    }),
  ]) {
    await assert.rejects(saveSchedule(harness, invalid), { status: 400 });
  }
  const brief = command({ kind: "brief", daily: true, preferences });
  const saved = await saveSchedule(harness, brief);
  assert.deepEqual(await saveSchedule(harness, brief), saved);
  await assert.rejects(saveSchedule(harness, { ...brief, cancel: true }), {
    status: 400,
  });
  for (let i = 1; i < 16; i++) await saveSchedule(harness, command());
  await assert.rejects(saveSchedule(harness, command()), { status: 429 });
  assert.equal((await readSchedules(harness)).records.length, 16);
});

test("DST recovery delivers each late reminder but one brief from current tasks and approval", async (t) => {
  const decision = { id: crypto.randomUUID(), title: "Pending" };
  const { harness, open } = await setup(t, async () => ({
    runs: [{ decision }],
  }));
  const preferences = { city: "", nba: "", nfl: "" };
  await saveSchedule(
    harness,
    command({ daily: true, kind: "brief", preferences })
  );
  await saveSchedule(harness, command({ daily: true }));
  const task = {
    id: crypto.randomUUID(),
    title: "Due today",
    due: "2027-03-15",
  };
  await saveWorkspace(harness, {
    commandId: crypto.randomUUID(),
    kind: "task",
    record: { ...task, revision: 0, projectId: null, status: "open" },
  });
  const now = Date.parse("2027-03-15T14:00Z");
  const reopened = await open(now);
  const next = Date.parse("2027-03-16T13:00Z");
  await t.waitFor(async () =>
    assert.ok(
      (await readSchedules(reopened)).records.every((r) => r.next === next)
    )
  );
  const { deliveries } = await readSchedules(reopened);
  assert.equal(deliveries.length, 4);
  const latest = Date.parse("2027-03-15T13:00Z");
  assert.deepEqual(
    deliveries
      .filter((d) => d.kind === "reminder")
      .map((d) => d.due)
      .sort(),
    [due, Date.parse("2027-03-14T13:00Z"), latest]
  );
  assert.partialDeepStrictEqual(
    deliveries.find((d) => d.kind === "brief"),
    {
      late: true,
      missed: 2,
      due: latest,
      brief: {
        at: now,
        tasks: [task],
        approval: decision,
        feeds: {},
        preferences,
      },
    }
  );
});

test("daily reminders remain accessible across multiple history pages after downtime and restart", async (t) => {
  const { harness, open } = await setup(t);
  await saveSchedule(harness, command({ daily: true }));
  const reopened = await open(Date.parse("2027-05-02T14:00Z"));
  await t.waitFor(
    async () =>
      assert.equal(
        (await readSchedules(reopened)).records[0].next,
        Date.parse("2027-05-03T13:00Z")
      ),
    { timeout: 15000 }
  );
  const recovered = await open(Date.parse("2027-05-02T15:00Z"));
  const latest = await readSchedules(recovered);
  assert.ok(latest.pages && latest.pages >= 2);
  const deliveries = [...latest.deliveries];
  for (let page = latest.pages; page > 0; page--) {
    deliveries.push(...(await readSchedules(recovered, page)).deliveries);
  }
  assert.equal(deliveries.length, 51);
  assert.equal(new Set(deliveries.map((d) => d.due)).size, 51);
  assert.equal(Math.min(...deliveries.map((d) => d.due)), due);
  assert.ok(
    deliveries.every((d) => d.status === "delivered" && d.missed === 0)
  );
});

test("inactive slots are reclaimed without erasing deliveries or replaying cancelled edited rules", async (t) => {
  const { harness, open } = await setup(t);
  const completed = command();
  await saveSchedule(harness, completed);
  const reopened = await open(due);
  await t.waitFor(async () =>
    assert.equal((await readSchedules(reopened)).deliveries.length, 1)
  );
  const history = (await readSchedules(reopened)).deliveries;
  const original = command({ date: "2030-01-01" });
  await saveSchedule(reopened, original);
  const edited = command({
    ...original.record,
    revision: 1,
    date: "2029-01-01",
  });
  await saveSchedule(reopened, edited);
  await saveSchedule(reopened, {
    ...command({ ...edited.record, revision: 2 }),
    cancel: true,
  });
  for (let n = 0; n < 130; n++) {
    const input = command({ date: "2028-01-01" });
    await saveSchedule(reopened, input);
    await saveSchedule(reopened, {
      ...command({ ...input.record, revision: 1 }),
      cancel: true,
    });
  }
  const recovered = await open(due + 60000);
  const snapshot = await readSchedules(recovered);
  assert.equal(snapshot.records.length, 128);
  assert.deepEqual(snapshot.deliveries, history);
  assert.ok(!snapshot.records.some((r) => r.id === original.record.id));
  for (const replay of [
    original,
    edited,
    command(original.record),
    command({ ...edited.record, revision: 0 }),
  ]) {
    await assert.rejects(saveSchedule(recovered, replay), { status: 400 });
  }
  assert.deepEqual(await readSchedules(recovered), snapshot);
});

test("cancellation during a brief read wins before delivery commits", async (t) => {
  const started = Promise.withResolvers<void>();
  const finish = Promise.withResolvers<{ runs: [] }>();
  const { harness, open } = await setup(t, () => {
    started.resolve();
    return finish.promise;
  });
  const input = command({ daily: true, kind: "brief" });
  await saveSchedule(harness, input);
  const reopened = await open(due);
  await started.promise;
  try {
    await saveSchedule(reopened, {
      ...command({ ...input.record, revision: 1 }),
      cancel: true,
    });
  } finally {
    finish.resolve({ runs: [] });
  }
  await t.waitFor(() => assert.deepEqual(reopened.wake(), { active: false }));
  assert.deepEqual((await readSchedules(reopened)).deliveries, []);
});

test("brief generation retries one occurrence across restarts and stops after attempt three", async (t) => {
  let attempts = 0;
  const { harness, open } = await setup(t, async () => {
    attempts++;
    throw new Error("Unavailable");
  });
  await saveSchedule(harness, command({ kind: "brief", daily: true }));
  let now = due;
  let id: string | undefined;
  for (let n = 1; n <= 3; n++) {
    const reopened = await open(now);
    await t.waitFor(async () =>
      assert.equal((await readSchedules(reopened)).deliveries[0]?.attempts, n)
    );
    const { deliveries } = await readSchedules(reopened);
    assert.equal(deliveries.length, 1);
    const [result] = deliveries;
    id ??= result.id;
    assert.equal(result.id, id);
    assert.equal(result.status, n < 3 ? "retry" : "failed");
    assert.equal(result.deliveredAt, undefined);
    assert.deepEqual(
      await readJobMetrics(reopened, {
        todayStart: due + 1,
        windowStart: due,
        now,
      }),
      {
        today: { delivered: 0, failed: 0, retries: 0, pending: 0 },
        last7Days: {
          delivered: 0,
          failed: n === 3 ? 1 : 0,
          retries: n - 1,
          pending: n < 3 ? 1 : 0,
        },
        unresolved: n < 3 ? 1 : 0,
        partial: false,
      }
    );
    if (n < 3) {
      assert.ok(result.retryAt && result.retryAt > now);
      now = result.retryAt;
    } else assert.equal(reopened.wake().at, Date.parse("2027-03-14T13:00Z"));
  }
  assert.equal(attempts, 3);
});

test("only browser owners can schedule; Pi delivers without a model or synthetic request", async (t) => {
  const token = crypto.randomUUID();
  const db = await startStorage(":memory:", token);
  const apiToken = crypto.randomUUID();
  let app = await startRunner(db.url, token, { mode: "bearer", apiToken });
  let closed = false;
  t.after(async () => {
    if (!closed) await app.close();
    await db.close();
  });
  for (const method of ["GET", "POST"]) {
    const response = await fetch(app.url + "/schedules", {
      method,
      headers: { authorization: `Bearer ${apiToken}` },
    });
    assert.equal(response.status, 404);
  }
  await app.close();
  const origin = "https://app.example.invalid";
  const iss = "https://team.cloudflareaccess.com";
  const email = "owner@example.invalid";
  const settings = authFromEnv({
    BROWSER_ISSUER: iss,
    BROWSER_AUDIENCE: "app",
    BROWSER_OWNER_EMAIL: email,
    BROWSER_ORIGIN: origin,
  });
  const keys = await generateKeyPair("RS256");
  const assertion = await new SignJWT({
    iss,
    aud: ["app"],
    email,
    type: "app",
    jti: crypto.randomUUID(),
  })
    .setProtectedHeader({ alg: "RS256", kid: "fixture" })
    .setNotBefore("0s")
    .setExpirationTime("1m")
    .sign(keys.privateKey);
  const send = fetch;
  t.mock.method(globalThis, "fetch", async (url: string, init: RequestInit) => {
    if (url === db.url + "/v1/storage") return send(url, init);
    assert.equal(String(url), iss + "/cdn-cgi/access/certs");
    return Response.json({
      keys: [{ ...(await exportJWK(keys.publicKey)), kid: "fixture" }],
    });
  });
  let now = due - 100;
  t.mock.method(Date, "now", () => now);
  app = await startRunner(db.url, token, settings);
  const req = request(app.url + "/schedules", {
    method: "POST",
    headers: {
      host: "app.example.invalid",
      origin,
      "cf-access-jwt-assertion": assertion,
    },
  });
  req.end(JSON.stringify(command()));
  const [response] = await once(req, "response");
  response.resume();
  assert.equal(response.statusCode, 200);
  now = due;
  await t.waitFor(async () => {
    const get = request(app.url + "/schedules", {
      headers: {
        host: "app.example.invalid",
        "cf-access-jwt-assertion": assertion,
      },
    });
    get.end();
    const [result] = await once(get, "response");
    let body = "";
    for await (const chunk of result) body += chunk;
    assert.equal(JSON.parse(body).deliveries[0]?.status, "delivered");
  });
  await app.close();
  closed = true;
  const reader = await connect(db.url, token);
  assert.equal(
    (await reader.scanSubmissions({}, 1, undefined, context)).items.length,
    0
  );
  await reader.close(context);
});
