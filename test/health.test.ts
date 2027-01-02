import assert from "node:assert/strict";
import test from "node:test";
import { Health } from "../src/health.ts";

test("health counts the current UTC hour and 167 preceding hours without losing stale timestamps", (t) => {
  let now = Date.parse("2026-12-31T23:59:59.999Z");
  t.mock.method(Date, "now", () => now);
  const health = new Health();
  health.record("model", 12, null);
  const successAt = now;
  now++;
  health.record("model", 15, "server");
  health.record("model", 17, "transport");
  now = Date.parse("2027-01-07T22:59:59.999Z");
  assert.equal(health.report().services.model.total, 3);
  now++;
  assert.deepEqual(health.report().services.model, {
    total: 2,
    successes: 0,
    successAt,
    at: successAt + 1,
    durationMs: 17,
    reason: "transport",
  });
  now += 3600000;
  assert.equal(health.report().services.model.total, 0);
  health.record("model", 1, null);
  assert.equal(health.report().services.model.total, 1);
  assert.equal(health.report().services.model.successAt, now);
});
