import assert from "node:assert/strict";
import test from "node:test";
import { workMetrics } from "../src/workspace-counts.ts";
import type { Project, Task, Workspace } from "../src/workspace.ts";

function project(
  id: string,
  status: Project["status"] = "active",
  archived = false
): Project {
  return {
    id,
    revision: 1,
    title: id,
    description: "",
    reference: "",
    status,
    archived,
  };
}

function task(
  id: string,
  projectId: string | null,
  status: Task["status"] = "open",
  due = "",
  completedAt?: string
): Task {
  return { id, revision: 1, title: id, projectId, status, due, completedAt };
}

test("work totals include unassigned and archived-project tasks, but project counts and progress do not include archived projects", () => {
  const workspace: Workspace = {
    projects: [
      project("a"),
      project("b"),
      project("p", "paused"),
      project("c", "completed"),
      project("archived", "active", true),
      project("archived-paused", "paused", true),
      project("archived-completed", "completed", true),
    ],
    tasks: [
      task("a-open", "a", "open", "2027-01-01"),
      task("a-done", "a", "completed"),
      task("a-cancelled", "a", "cancelled", "2027-01-01"),
      task("a-done-2", "a", "completed"),
      task("p-cancelled", "p", "cancelled"),
      task("c-open", "c", "open", "2027-01-02"),
      task("archived-open", "archived", "open", "2027-01-01"),
      task("unassigned-open", null, "open", "2027-01-01"),
      task("undated", null),
      task("future-due", null, "open", "2027-01-03"),
    ],
  };
  assert.deepEqual(workMetrics(workspace, "2027-01-02", "America/New_York"), {
    projects: { active: 2, paused: 1, completed: 1 },
    open: 6,
    overdue: 3,
    completedToday: 0,
    completedLast7Days: 0,
    progress: [
      { project: project("a"), completed: 2, total: 3 },
      { project: project("b"), completed: 0, total: 0 },
      { project: project("p", "paused"), completed: 0, total: 0 },
      { project: project("c", "completed"), completed: 0, total: 1 },
    ],
  });
});

test("completion periods use the latest completion on owner calendar days, including today but not future days", () => {
  const workspace: Workspace = {
    projects: [project("archived", "completed", true)],
    tasks: [
      task("before-week", null, "completed", "", "2026-12-27T04:59:59.999Z"),
      task("week-start", null, "completed", "", "2026-12-27T05:00:00Z"),
      task("yesterday", null, "completed", "", "2027-01-02T04:59:59.999Z"),
      task("today", "archived", "completed", "", "2027-01-02T05:00:00Z"),
      task("today-end", null, "completed", "", "2027-01-03T04:59:59.999Z"),
      task("tomorrow", null, "completed", "", "2027-01-03T05:00:00Z"),
      task("reopened", null, "open", "", "2027-01-02T12:00:00Z"),
      task("cancelled", null, "cancelled", "", "2027-01-02T12:00:00Z"),
      task("legacy-without-timestamp", null, "completed"),
    ],
  };
  const metrics = workMetrics(workspace, "2027-01-02", "America/New_York");
  assert.equal(metrics.completedToday, 2);
  assert.equal(metrics.completedLast7Days, 4);
});

for (const fixture of [
  {
    today: "2027-03-14",
    beforeWeek: "2027-03-08T04:59:59.999Z",
    weekStart: "2027-03-08T05:00:00Z",
    beforeToday: "2027-03-14T04:59:59.999Z",
    todayStart: "2027-03-14T05:00:00Z",
    clockBefore: "2027-03-14T06:59:59Z",
    clockAfter: "2027-03-14T07:00:00Z",
    todayEnd: "2027-03-15T03:59:59.999Z",
    tomorrow: "2027-03-15T04:00:00Z",
  },
  {
    today: "2027-11-07",
    beforeWeek: "2027-11-01T03:59:59.999Z",
    weekStart: "2027-11-01T04:00:00Z",
    beforeToday: "2027-11-07T03:59:59.999Z",
    todayStart: "2027-11-07T04:00:00Z",
    clockBefore: "2027-11-07T05:30:00Z",
    clockAfter: "2027-11-07T06:30:00Z",
    todayEnd: "2027-11-08T04:59:59.999Z",
    tomorrow: "2027-11-08T05:00:00Z",
  },
]) {
  test(`completion windows follow calendar days across DST on ${fixture.today}`, () => {
    const { today, ...instants } = fixture;
    const workspace: Workspace = {
      projects: [],
      tasks: Object.entries(instants).map(([id, at]) =>
        task(id, null, "completed", "", at)
      ),
    };
    const metrics = workMetrics(workspace, today, "America/New_York");
    assert.equal(metrics.completedToday, 4);
    assert.equal(metrics.completedLast7Days, 6);
  });
}

test("reopening removes a completion and completing again counts the task once using its latest transition", () => {
  const current = task("repeat", null, "completed", "", "2027-01-01T12:00:00Z");
  const workspace: Workspace = { projects: [], tasks: [current] };
  assert.equal(
    workMetrics(workspace, "2027-01-02", "UTC").completedLast7Days,
    1
  );
  current.status = "open";
  current.completedAt = null;
  assert.equal(
    workMetrics(workspace, "2027-01-02", "UTC").completedLast7Days,
    0
  );
  current.status = "completed";
  current.completedAt = "2027-01-02T12:00:00Z";
  const metrics = workMetrics(workspace, "2027-01-02", "UTC");
  assert.equal(metrics.completedToday, 1);
  assert.equal(metrics.completedLast7Days, 1);
});

test("an empty workspace has zero counts and no project progress", () => {
  assert.deepEqual(
    workMetrics({ projects: [], tasks: [] }, "2027-01-02", "UTC"),
    {
      projects: { active: 0, paused: 0, completed: 0 },
      open: 0,
      overdue: 0,
      completedToday: 0,
      completedLast7Days: 0,
      progress: [],
    }
  );
});
