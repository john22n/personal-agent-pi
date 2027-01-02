import assert from "node:assert/strict";
import test from "node:test";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import { createModels, type Message } from "@earendil-works/pi-ai";
import { createRegistry, Harness } from "@earendil-works/pi-durable";
import { chat, workspaceExtension } from "../src/chat-approval.ts";
import { openChat } from "../src/chat.ts";
import { chatProvider, readUsage } from "../src/chat-provider.ts";
import { Health } from "../src/health.ts";
import { connect } from "../src/remote.ts";
import { startStorage } from "./backend.ts";
import { fixture } from "./chat-fixture.ts";

test("Chat rejects an uninstalled extension even when Pi resolves the expected tool", async (t) => {
  const token = crypto.randomUUID();
  const db = await startStorage(":memory:", token);
  const registry = createRegistry();
  const extension = workspaceExtension(() => harness, true);
  registry.install(extension);
  const storage = await connect(db.url, token, {});
  const harness: Harness = await Harness.open(
    storage,
    { models: createModels(), registry },
    context
  );
  t.after(async () => {
    await harness.close(context);
    await db.close();
  });
  const conversation = await harness.createConversation(
    {
      ownership: { kind: "ownerless" },
      agent: { extensions: [extension, { name: "missing.gate" }] },
      async init(tx, id) {
        (await tx.doc(chat)).conversationId = id;
      },
    },
    context
  );
  assert.deepEqual((await conversation.agent(context)).extensions, [extension]);
  await assert.rejects(
    openChat(harness, storage, true, extension),
    /Unexpected Chat extension selection/
  );
});

test("Chat reserves before dispatch, reconciles usage and keeps uncertain spend across restarts", async (t) => {
  const token = crypto.randomUUID();
  const db = await startStorage(":memory:", token);
  const models = createModels();
  const open = async () =>
    Harness.open(
      await connect(db.url, token, {}),
      { models, registry: createRegistry() },
      context
    );
  let harness = await open();
  t.after(async () => {
    await harness.close(context);
    await db.close();
  });
  const requests: Request[] = [];
  const health = new Health();
  const modelHealth = () => health.report().services.model;
  let status = 200;
  let event: object | undefined;
  models.setProvider(
    chatProvider(
      {
        apiKey: "sk-synthetic",
        async fetch(url, init) {
          requests.push(new Request(url, init));
          if (event)
            return new Response(
              `${"error" in event ? "event: error\n" : ""}data: ${JSON.stringify(event)}\n\n`,
              { headers: { "content-type": "text/event-stream" } }
            );
          return status === 200
            ? fixture("Finished")
            : new Response("sensitive failure detail", { status });
        },
      },
      () => harness,
      health
    )
  );
  const model = models.getModel("openai", "gpt-5.4-mini")!;
  const user = {
    role: "user",
    timestamp: 0,
    content: "Look up a sample.",
  } as const;
  const run = (...messages: Message[]) =>
    models.completeSimple(model, { messages });
  const reply = await run({ ...user, content: "old".repeat(8000) }, user);
  assert.equal(reply.stopReason, "stop");
  const payload = await requests[0].json();
  assert.equal(payload.store, false);
  assert.equal(payload.max_output_tokens, 1024);
  assert.equal(payload.parallel_tool_calls, false);
  assert.ok(!JSON.stringify(payload).includes("oldold"));
  assert.match(
    (await run(user, reply, reply, reply)).errorMessage!,
    /round limit/
  );
  assert.match(
    (await run({ ...user, content: "z".repeat(40000) })).errorMessage!,
    /input limit/
  );
  assert.equal(requests.length, 1);
  assert.equal(modelHealth().successes, 1);
  const successAt = modelHealth().successAt;
  const now = Date.now;
  let offset = 0;
  t.mock.method(Date, "now", () => now() + offset);
  for (status of [401, 403, 429]) {
    const result = await run(user);
    assert.equal(
      result.errorMessage,
      status === 429
        ? "Provider usage limit reached."
        : "Provider authentication failed."
    );
    assert.equal((await run(user)).errorMessage, result.errorMessage);
    assert.equal(modelHealth().reason, status === 429 ? "rate-limit" : "auth");
    assert.equal(modelHealth().successAt, successAt);
    assert.equal(modelHealth().total, requests.length);
    offset += 61_000;
  }
  assert.equal(requests.length, 4);
  for (const [failure, expected, reason] of [
    [
      {
        type: "response.failed",
        response: {
          status: "failed",
          usage: { input_tokens: 13, output_tokens: 2 },
          error: { code: "insufficient_quota", message: "private" },
        },
      },
      "Provider usage limit reached.",
      "quota",
    ],
    [
      { type: "error", code: "invalid_api_key", message: "private" },
      "Provider authentication failed.",
      "auth",
    ],
    [
      { error: { code: "insufficient_quota", message: "private" } },
      "Chat stream failed. Try again in a minute.",
      "quota",
    ],
  ] as const) {
    event = failure;
    assert.equal((await run(user)).errorMessage, expected);
    event = undefined;
    assert.equal((await run(user)).errorMessage, expected);
    assert.equal(modelHealth().reason, reason);
    assert.equal(modelHealth().total, requests.length);
    offset += 61_000;
  }
  assert.equal(requests.length, 7);
  // 24 uncertain calls plus the fractional cost of two successes leave less than one reservation.
  status = 200;
  assert.equal((await run(user)).stopReason, "stop");
  assert.equal(modelHealth().reason, null);
  assert.equal(modelHealth().successes, 2);
  status = 500;
  for (let i = 0; i < 18; i++)
    assert.equal((await run(user)).errorMessage, "Chat request failed.");
  await harness.close(context);
  harness = await open();
  assert.equal((await run(user)).errorMessage, "Chat budget exhausted.");
  assert.equal(requests.length, 26);
  assert.equal(modelHealth().total, 26);
  assert.equal(modelHealth().reason, "server");
  const report = await readUsage(harness, {
    todayStart: Date.now() - 30_000,
    windowStart: now() - 60_000,
    now: Date.now(),
  });
  assert.deepEqual(report.last7Days, {
    calls: 26,
    missing: 24,
    input: 215,
    output: 36,
    cost: null,
  });
  assert.deepEqual(report.today, {
    calls: 19,
    missing: 18,
    input: 101,
    output: 17,
    cost: null,
  });
});
