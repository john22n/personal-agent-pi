import assert from "node:assert/strict";
import { once } from "node:events";
import {
  Agent,
  createServer,
  request,
  type OutgoingHttpHeaders,
} from "node:http";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import test, { type TestContext } from "node:test";
import {
  createRegistry,
  type Extension,
  type Registry,
} from "@earendil-works/pi-durable";
import { exportJWK, generateKeyPair, SignJWT, type JWTPayload } from "jose";
import { authFromEnv } from "../src/access.ts";
import { startRunner } from "../src/runner.ts";
import type { HealthReport } from "../src/health.ts";
import { startStorage } from "./backend.ts";
import { stageAssets } from "./assets.ts";
import { fixture } from "./chat-fixture.ts";

const browser = {
  BROWSER_ISSUER: "https://team.cloudflareaccess.com",
  BROWSER_AUDIENCE: "owner-app",
  BROWSER_OWNER_EMAIL: "owner@example.invalid",
  BROWSER_ORIGIN: "https://app.example.invalid",
};
const storageToken = crypto.randomUUID();
const keys = await generateKeyPair("RS256");
const jwk = { ...(await exportJWK(keys.publicKey)), kid: "test" };
const origin = browser.BROWSER_ORIGIN;
const assertion = "cf-access-jwt-assertion";

function sign(overrides: JWTPayload = {}, key = keys.privateKey) {
  const now = Math.floor(Date.now() / 1000);
  return new SignJWT({
    iss: browser.BROWSER_ISSUER,
    aud: [browser.BROWSER_AUDIENCE],
    email: browser.BROWSER_OWNER_EMAIL,
    type: "app",
    nbf: now - 1,
    exp: now + 60,
    jti: crypto.randomUUID(),
    ...overrides,
  })
    .setProtectedHeader({ alg: "RS256", kid: jwk.kid })
    .sign(key);
}

async function setup(
  t: TestContext,
  chatFetch?: typeof fetch,
  beforeOpen?: (t: TestContext) => void,
  scoresSocket?: string,
  storageFault?: () => Response | undefined
) {
  const db = await startStorage(":memory:", storageToken);
  let app: Awaited<ReturnType<typeof startRunner>> | undefined;
  t.after(async () => {
    await app?.close();
    await db.close();
  });
  const send = globalThis.fetch;
  t.mock.method(globalThis, "fetch", async (url: string, init: RequestInit) => {
    if (url === db.url + "/v1/storage")
      return storageFault?.() ?? send(url, init);
    assert.equal(String(url), browser.BROWSER_ISSUER + "/cdn-cgi/access/certs");
    return Response.json({ keys: [jwk] });
  });
  beforeOpen?.(t);
  const open = () =>
    startRunner(
      db.url,
      storageToken,
      authFromEnv(browser),
      undefined,
      undefined,
      chatFetch && { apiKey: "fixture", fetch: chatFetch },
      scoresSocket
    );
  app = await open();
  function device() {
    const agent = new Agent({ keepAlive: true, maxSockets: 1 });
    t.after(() => agent.destroy());
    return async (
      path: string,
      headers: OutgoingHttpHeaders,
      body?: string | Buffer
    ) => {
      assert.ok(app);
      const req = request(app.url + path, {
        agent,
        method: body ? "POST" : "GET",
        headers: { host: "app.example.invalid", ...headers },
      });
      req.end(body);
      const [res] = await once(req, "response");
      let text = "";
      for await (const chunk of res) text += chunk;
      return { status: res.statusCode, text, reused: req.reusedSocket };
    };
  }
  device.restart = async (beforeOpen?: (t: TestContext) => void) => {
    await app?.close();
    app = undefined;
    beforeOpen?.(t);
    app = await open();
  };
  return device;
}

async function ownerClient(
  device: Awaited<ReturnType<typeof setup>>,
  path: "/workspace" | "/chat" | "/chat?drafts" | "/memory" | "/schedules"
) {
  const send = device();
  const headers = { [assertion]: await sign(), origin };
  return async (input?: unknown, expected: number | "raw" = 200) => {
    const command =
      input && typeof input === "object" &&
      (path === "/workspace" || (path === "/chat" && "draft" in input))
        ? { commandId: crypto.randomUUID(), ...input }
        : input;
    const response = await send(path, headers, JSON.stringify(command));
    if (expected === "raw") return response;
    assert.equal(response.status, expected);
    return JSON.parse(response.text);
  };
}

const workspaceClient = (device: Awaited<ReturnType<typeof setup>>) =>
  ownerClient(device, "/workspace");
const chatClient = (device: Awaited<ReturnType<typeof setup>>) =>
  ownerClient(device, "/chat");

test("Chat links a draft without parking this or the next input", async (t) => {
  const args = { title: "Trip", destination: "Team", body: "  See you soon!\n" };
  const replies = [fixture({ tool: "drafts_propose", args }), fixture("Prepared"), fixture("Next")];
  const device = await setup(t, async () => replies.shift()!);
  const chat = await chatClient(device);
  const list = await ownerClient(device, "/chat?drafts");
  assert.equal((await device()("/chat?drafts", {})).status, 401);
  const input = { requestId: crypto.randomUUID(), text: "Prepare a note" };
  await chat(input);
  await chat({ requestId: crypto.randomUUID(), text: "Another question" });
  await t.waitFor(async () => assert.equal((await chat()).runs[1].answer, "Next"));
  await device.restart();
  await chat(input);
  const { drafts } = await list();
  assert.equal(drafts.length, 1);
  const { id } = drafts[0];
  assert.deepEqual(drafts[0], { ...args, id, revision: 1, status: "awaiting-approval" });
  const { runs } = await chat();
  assert.deepEqual(runs[0].draftIds, [id]);
  assert.ok(runs[0].steps.includes("Draft prepared"));
  assert.equal(runs[1].draftIds, undefined);
});

test("Chat rejects malformed drafts and model attempts to authorize delivery", async (t) => {
  const args = { title: "Note", destination: "Team", body: "Hello" };
  const attempts = [
    { tool: "drafts_propose", args: { ...args, destination: "  " } },
    { tool: "drafts_propose", args: { ...args, title: "a".repeat(101) } },
    { tool: "drafts_propose", args: { ...args, connector: "test", action: "approve" } },
    { tool: "drafts_approve", args },
  ];
  const replies = attempts.flatMap(call => [fixture(call), fixture("Stopped")]);
  const device = await setup(t, async () => replies.shift()!);
  const chat = await chatClient(device);
  for (const [i, { tool }] of attempts.entries()) {
    await chat({ requestId: crypto.randomUUID(), text: tool });
    await t.waitFor(async () => assert.equal((await chat()).runs[i].answer, "Stopped"));
    const run = (await chat()).runs[i];
    assert.equal(run.draftIds, undefined);
    assert.ok(run.steps.includes("Tool failed"));
  }
  const list = await ownerClient(device, "/chat?drafts");
  assert.deepEqual(await list(), { drafts: [] });
});

test("Only the owner can review a draft revision for manual copy", async (t) => {
  const args = { title: "Update", destination: "Team", body: "Hello" };
  const replies = [fixture({ tool: "drafts_propose", args }), fixture("Ready")];
  const device = await setup(t, async () => replies.shift()!);
  const chat = await chatClient(device);
  const list = await ownerClient(device, "/chat?drafts");
  await chat({ requestId: crypto.randomUUID(), text: "Draft" });
  await t.waitFor(async () => assert.equal((await chat()).runs[0].answer, "Ready"));
  const [{ id }] = (await list()).drafts;
  const draft = { id, revision: 1, action: "approve" };
  const other = await sign({ email: "other@example.invalid" });
  assert.equal((await device()("/chat", { origin, [assertion]: other }, JSON.stringify({ draft }))).status, 401);
  assert.equal((await device()("/chat", { [assertion]: await sign() }, JSON.stringify({ draft }))).status, 403);
  await chat({ draft, requestId: crypto.randomUUID() }, 400);
  await chat({ draft, commandId: "invalid" }, 400);
  const invalid = Buffer.from(JSON.stringify({ commandId: crypto.randomUUID(), draft: { ...draft, action: "edit", body: "!" } }));
  invalid[invalid.indexOf("!")] = 0xff;
  assert.equal((await device()("/chat", { origin, [assertion]: await sign() }, invalid)).status, 400);
  for (const change of [{ connector: "test" }, { body: "forged" }, { action: "send" },
    { action: "edit" }, { action: "edit", destination: " " }, { action: "edit", body: "\ud800" },
    { action: "edit", body: "a".repeat(3001) }, { action: "edit", destination: "a".repeat(201) }]) {
    await chat({ draft: { ...draft, ...change } }, 400);
  }
  const second = await chatClient(device);
  const commands = [chat, second].map(() => ({ commandId: crypto.randomUUID(), draft }));
  const results = await Promise.all([chat(commands[0], "raw"), second(commands[1], "raw")]);
  assert.deepEqual(results.map(r => r.status).sort(), [200, 409]);
  await device.restart();
  assert.equal((await chat(commands[results.findIndex(r => r.status === 200)])).status, "approved");
  await chat({ draft }, 409);
  assert.deepEqual((await list()).drafts, [{ ...args, id, status: "approved", revision: 2 }]);
  const edit = { id, revision: 2, action: "edit", destination: "New", body: "  👋\n" };
  assert.deepEqual(await chat({ draft: edit }), { ...args, id, revision: 3, status: "draft", destination: "New", body: "  👋\n" });
  await chat({ draft: { ...draft, revision: 3 } }, 409);
  assert.equal((await chat({ draft: { id, revision: 3, action: "review" } })).status, "awaiting-approval");
  assert.equal((await chat({ draft: { ...draft, revision: 4 } })).status, "approved");
  assert.equal((await chat({ draft: { id, revision: 5, action: "discard" } })).status, "discarded");
  await chat({ draft: { ...edit, revision: 6 } }, 409);
});

async function healthReader(device: Awaited<ReturnType<typeof setup>>) {
  const send = device();
  const owner = { [assertion]: await sign(), origin };
  return async (): Promise<HealthReport> => {
    const response = await send("/workspace?health", owner);
    assert.equal(response.status, 200);
    return JSON.parse(response.text);
  };
}

test("health is an exact signed read and excludes polling, assets and client errors", async (t) => {
  const device = await setup(t);
  const send = device();
  const owner = { [assertion]: await sign(), origin };
  const read = await healthReader(device);
  assert.equal((await send("/workspace?health", {})).status, 401);
  assert.equal((await send("/workspace?health=1", owner)).status, 404);
  assert.equal((await send("/workspace?health", owner, "{}")).status, 404);
  await send("/", owner);
  assert.equal((await send("/workspace", owner, "{}")).status, 400);
  const empty = {
    at: null,
    successAt: null,
    durationMs: null,
    reason: null,
    total: 0,
    successes: 0,
  };
  const first = await read();
  assert.deepEqual(first.services.app, empty);
  assert.deepEqual(first.services.model, empty);
  assert.equal((await send("/workspace", owner)).status, 200);
  const {
    now,
    since,
    services: { app },
  } = await read();
  assert.equal(app.total, 1);
  assert.equal(app.successes, 1);
  assert.equal(app.at, app.successAt);
  assert.ok(app.at! >= since && app.at! <= now && app.durationMs! >= 0);
});

test("health counts storage attempts, not cached reads or reporting, through outage and recovery", async (t) => {
  let attempts = 0,
    models = 0;
  let fault: Response | Error | undefined;
  const device = await setup(
    t,
    async () => {
      models++;
      return fixture("hello");
    },
    undefined,
    undefined,
    () => {
      attempts++;
      if (fault instanceof Error) throw fault;
      return fault;
    }
  );
  const send = device();
  const owner = { [assertion]: await sign(), origin };
  const read = await healthReader(device);
  const first = (await read()).services.storage;
  assert.ok(attempts > 0);
  assert.equal(first.successes, attempts);
  await send("/skills", owner);
  for (const [response, reason] of [
    [new Response("private", { status: 503 }), "server"],
    [new Response("private"), "invalid"],
    [new Error("private"), "transport"],
  ] as const) {
    fault = response;
    assert.equal((await send("/requests/example", owner)).status, 503);
    const before = attempts;
    const report = await read();
    assert.equal(attempts, before);
    assert.equal(report.services.storage.total, attempts);
    assert.equal(report.services.storage.reason, reason);
    assert.equal(report.services.storage.successAt, first.successAt);
    assert.ok(!JSON.stringify(report).includes("private"));
  }
  fault = undefined;
  assert.equal((await send("/requests/example", owner)).status, 404);
  const last = (await read()).services.storage;
  assert.equal(last.reason, null);
  assert.equal(last.successes, first.successes + 1);
  assert.equal(models, 0);
});

test("health counts hydrated owner documents as successful storage reads after restart", async (t) => {
  const device = await setup(t);
  const memory = await ownerClient(device, "/memory");
  const item = { id: crypto.randomUUID(), text: "Example preference" };
  await memory({
    ...item,
    commandId: crypto.randomUUID(),
    action: "add",
    revision: 0,
  });
  await device.restart();
  const read = await healthReader(device);
  const initial = (await read()).services.storage;
  assert.deepEqual((await memory()).preferences, [item]);
  const { storage } = (await read()).services;
  assert.ok(storage.total > initial.total);
  assert.equal(storage.successes, storage.total);
  assert.equal(storage.reason, null);
});

async function modelReport(
  t: TestContext,
  device: Awaited<ReturnType<typeof setup>>
) {
  const chat = await chatClient(device);
  const read = await healthReader(device);
  await chat({ requestId: crypto.randomUUID(), text: "hello" });
  await t.waitFor(async () =>
    assert.equal((await read()).services.model.total, 1)
  );
  return read();
}

test("health distinguishes model transport, authentication and quota errors from rate limits", async (t) => {
  for (const [status, code, reason] of [
    [0, "", "transport"],
    [401, "invalid_request_error", "auth"],
    [429, "insufficient_quota", "quota"],
    [429, "rate_limit_exceeded", "rate-limit"],
  ] as const) {
    await t.test(reason, async (t) => {
      const device = await setup(t, async () => {
        if (!status) throw Error("private");
        return Response.json(
          { error: { code, message: "private" } },
          { status }
        );
      });
      const report = await modelReport(t, device);
      assert.equal(report.services.model.reason, reason);
      assert.ok(!JSON.stringify(report).includes("private"));
    });
  }
});

test("health excludes durable pause time from model failures", async (t) => {
  for (const kind of ["HTTP", "stream"]) {
    await t.test(kind, async (t) => {
      let elapsed = 0;
      t.mock.method(performance, "now", () => elapsed);
      const device = await setup(
        t,
        async () => {
          elapsed = 17;
          return kind === "HTTP"
            ? new Response(null, { status: 401 })
            : new Response(
                'data: {"type":"error","code":"invalid_api_key"}\n\n',
                {
                  headers: { "content-type": "text/event-stream" },
                }
              );
        },
        undefined,
        undefined,
        () => {
          if (elapsed) elapsed += 500;
          return undefined;
        }
      );
      const { model } = (await modelReport(t, device)).services;
      assert.equal(model.reason, "auth");
      assert.equal(model.durationMs, 17);
    });
  }
});

test("health needs meaningful model output, not usage or just a completion event", async (t) => {
  const message = { type: "message", role: "assistant", id: "msg_1" };
  const text = {
    ...message,
    content: [{ type: "output_text", text: "hello" }],
  };
  const refusal = {
    ...message,
    content: [{ type: "refusal", refusal: "I cannot help with that." }],
  };
  const reasoning = { type: "reasoning", id: "rs_1", summary: [] };
  for (const [name, item, output, reason] of [
    ["empty", text, [], "invalid"],
    ["missing content", text, [message], "invalid"],
    ["partial output", text, [text, { ...message, id: "msg_2" }], "invalid"],
    [
      "partial content",
      text,
      [{ ...text, content: [...text.content, { type: "refusal" }] }],
      "invalid",
    ],
    ["reasoning alone", text, [reasoning], "invalid"],
    ["reasoning and text", text, [reasoning, text], null],
    ["refusal", refusal, [refusal], null],
    ["valid without usage", text, [text], null],
  ] as const) {
    await t.test(name, async (t) => {
      const device = await setup(t, async () => {
        const events = [
          { type: "response.created", response: { id: crypto.randomUUID() } },
          { type: "response.output_item.done", output_index: 0, item },
          {
            type: "response.completed",
            response: { status: "completed", output },
          },
        ];
        return new Response(
          events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join(""),
          {
            headers: { "content-type": "text/event-stream" },
          }
        );
      });
      const { model, app } = (await modelReport(t, device)).services;
      assert.equal(model.reason, reason);
      assert.equal(model.successAt, reason ? null : model.at);
      assert.equal(app.reason, null);
    });
  }
});

test("Chat pins ordered skills per message, deduplicates selection, and never carries instructions into later runs", async (t) => {
  const payloads: string[] = [];
  const first = Promise.withResolvers<Response>();
  const device = await setup(t, async (_url, init) => {
    payloads.push(String(init?.body));
    return payloads.length === 1 ? first.promise : fixture("Finished");
  });
  const chat = await chatClient(device);
  const input = {
    requestId: crypto.randomUUID(),
    text: "Hello",
    skills: ["reviewing-status", "managing-work"],
  };
  const memory = await ownerClient(device, "/memory");
  await memory({
    commandId: crypto.randomUUID(),
    action: "add",
    id: crypto.randomUUID(),
    revision: 0,
    text: "PRIVATE-MEMORY-SENTINEL",
  });
  for (const skills of [
    ["unknown"],
    ["managing-work", "managing-work"],
    "managing-work",
    [1],
  ]) {
    await chat({ ...input, skills }, 400);
  }
  await chat(input);
  await chat(input);
  await chat({ ...input, skills: [...input.skills].reverse() }, 409);
  await chat({ ...input, skills: [] }, 409);
  await chat({ requestId: crypto.randomUUID(), text: "No skills" });
  const queued = {
    requestId: crypto.randomUUID(),
    text: "Memory workflow",
    skills: ["managing-memory"],
  };
  await chat(queued);
  await chat(queued);
  await chat({ ...queued, skills: [] }, 409);
  await t.waitFor(async () =>
    assert.equal((await chat()).runs[1].status, "queued")
  );
  const pins = (await chat()).runs[0].skills;
  assert.equal((await chat()).runs[2].skills[0].name, "managing-memory");
  assert.deepEqual(
    pins.map((pin: { name: string }) => pin.name),
    input.skills
  );
  assert.deepEqual(
    pins.map((pin: { version: string }) => pin.version),
    ["1.1.0", "1.0.0"]
  );
  assert.ok(
    pins.every((pin: { digest: string }) => /^[a-f0-9]{64}$/.test(pin.digest))
  );
  first.resolve(fixture("Finished"));
  await t.waitFor(async () =>
    assert.equal((await chat()).runs[2].status, "completed")
  );
  assert.match(payloads[0], /reviewing-status/);
  assert.match(payloads[0], /managing-work/);
  assert.doesNotMatch(payloads[1], /reviewing-status|managing-work/);
  assert.match(payloads[2], /managing-memory/);
  assert.doesNotMatch(payloads[2], /reviewing-status|managing-work/);
  assert.doesNotMatch(payloads.join("\n"), /PRIVATE-MEMORY-SENTINEL/);
  await device.restart();
  await chat(input);
  assert.deepEqual((await chat()).runs[0].skills, pins);
  assert.equal(payloads.length, 3);
});

test("Selected skills restrict task tools without granting writes or changing the approval gate", async (t) => {
  let requests = 0;
  const device = await setup(t, async () =>
    fixture(++requests % 2 ? { title: "Approved task" } : "Finished")
  );
  const chat = await chatClient(device);
  const workspace = await workspaceClient(device);
  const waitForStatus = (status: "completed" | "waiting") =>
    t.waitFor(
      async () => {
        const latest = (await chat()).runs.at(-1);
        assert.equal(latest.status, status);
        return latest;
      },
      { timeout: 5000 }
    );
  for (const skills of [
    ["reviewing-status"],
    ["managing-memory"],
    ["managing-schedules"],
    ["reviewing-status", "managing-memory"],
  ]) {
    await chat({ requestId: crypto.randomUUID(), text: "Create task", skills });
    const run = await waitForStatus("completed");
    assert.ok(run.steps.includes("Tool failed"));
    assert.deepEqual((await workspace()).tasks, []);
  }
  await chat({
    requestId: crypto.randomUUID(),
    text: "Create task",
    skills: ["managing-memory", "managing-work"],
  });
  const { decision, skills } = await waitForStatus("waiting");
  await device.restart();
  assert.deepEqual((await chat()).runs.at(-1).skills, skills);
  assert.deepEqual((await workspace()).tasks, []);
  await chat({ decisionId: decision.id, allow: true });
  await waitForStatus("completed");
  assert.equal((await workspace()).tasks[0].title, "Approved task");
});

function rejectPackage(t: TestContext) {
  const decoder = t.mock.method(TextDecoder.prototype, "decode", () => {
    decoder.mock.restore();
    throw new Error("Invalid reviewed package fixture");
  });
}

test("Incompatible pending pins pause Chat before runner resume while Workspace stays usable", async (t) => {
  const payloads: string[] = [];
  const device = await setup(t, async (_url, init) => {
    payloads.push(String(init?.body));
    return fixture(
      payloads.length === 1 ? { title: "Pending task" } : "Recovered"
    );
  });
  const chat = await chatClient(device);
  const workspace = await workspaceClient(device);
  await chat({ requestId: crypto.randomUUID(), text: "Create task" });
  await t.waitFor(async () =>
    assert.equal((await chat()).runs[0].status, "waiting")
  );
  const decisionId = (await chat()).runs[0].decision.id;
  await chat({
    requestId: crypto.randomUUID(),
    text: "Pending input",
    skills: ["managing-work"],
  });
  const pins = (await chat()).runs[1].skills;
  await device.restart(rejectPackage);
  assert.match((await chat()).paused, /missing or incompatible/);
  await chat({ requestId: crypto.randomUUID(), text: "Another input" }, 409);
  await chat({ decisionId, allow: false }, 409);
  const send = device();
  const owner = { [assertion]: await sign(), origin };
  const body = JSON.stringify({ requestId: "synthetic" });
  assert.equal(JSON.parse((await send("/schedules", owner)).text).paused, true);
  assert.equal((await send("/requests", owner, body)).status, 409);
  assert.equal((await send("/requests/synthetic", owner)).status, 404);
  await workspace({
    kind: "task",
    record: {
      ...task,
      id: crypto.randomUUID(),
      title: "Available while paused",
    },
  });
  await device.restart(rejectPackage);
  assert.match((await chat()).paused, /missing or incompatible/);
  assert.partialDeepStrictEqual((await chat()).runs[1], {
    status: "queued",
    skills: pins,
  });
  assert.equal(payloads.length, 1);
  await device.restart();
  assert.equal((await chat()).paused, undefined);
  assert.equal(
    JSON.parse((await send("/schedules", owner)).text).paused,
    false
  );
  await chat({ decisionId, allow: false });
  await t.waitFor(async () =>
    assert.equal((await chat()).runs[1].answer, "Recovered")
  );
  assert.equal(payloads.length, 3);
  assert.match(payloads[2], /# managing-work/);
  assert.equal((await workspace()).tasks[0].title, "Available while paused");
  assert.equal((await send("/requests", owner, body)).status, 200);
});

test("A rejected reviewed package disables the catalog without taking Workspace offline", async (t) => {
  const device = await setup(
    t,
    async () => fixture("Ordinary Chat"),
    rejectPackage
  );
  const workspace = await workspaceClient(device);
  await workspace({
    kind: "task",
    record: { ...task, id: crypto.randomUUID(), title: "Still usable" },
  });
  assert.equal((await workspace()).tasks[0].title, "Still usable");
  const chat = await chatClient(device);
  await chat(
    {
      requestId: crypto.randomUUID(),
      text: "Hello",
      skills: ["managing-work"],
    },
    400
  );
  await chat({ requestId: crypto.randomUUID(), text: "Hello" });
  await t.waitFor(async () =>
    assert.equal((await chat()).runs[0].answer, "Ordinary Chat")
  );
});

const task = {
  id: crypto.randomUUID(),
  revision: 0,
  title: "Plan",
  projectId: null,
  due: "",
  status: "open",
};
const project = {
  id: crypto.randomUUID(),
  revision: 0,
  title: "Trip",
  description: "",
  reference: "https://example.invalid/plan",
  status: "paused",
  archived: false,
};

test("workspace rejects invalid commands, dates, references and dangling assignments without writing", async (t) => {
  const save = await workspaceClient(await setup(t));
  for (const input of [
    null,
    {},
    { kind: "task", record: null },
    { kind: "other", record: task },
    { kind: "project", record: project, confirmOpen: "1" },
    { kind: "task", record: task, extra: true },
  ]) {
    await save(input, 400);
  }
  for (const fields of [
    { id: "bad" },
    { revision: 1 },
    { revision: -1 },
    { title: "  " },
    { title: "x".repeat(101) },
    { due: "2027-02-29" },
    { due: "today" },
    { projectId: project.id },
    { status: "active" },
    { extra: true },
  ]) {
    await save({ kind: "task", record: { ...task, ...fields } }, 400);
  }
  for (const fields of [
    { archived: 1 },
    { status: "open" },
    { reference: "javascript:alert(1)" },
    { reference: "https://example.invalid/" + "x".repeat(500) },
    { description: "x".repeat(1001) },
  ]) {
    await save({ kind: "project", record: { ...project, ...fields } }, 400);
  }
  assert.deepEqual(await save(), { tasks: [], projects: [] });
});

test("workspace stays readable after checkpoints and an over-capacity write", async (t) => {
  const device = await setup(t);
  const save = await workspaceClient(device);
  const projects = [];
  const record = {
    ...project,
    title: "\u0001".repeat(100),
    description: "\u0001".repeat(1000),
  };
  for (let i = 0; i < 80; i++) {
    const result = await save(
      { kind: "project", record: { ...record, id: crypto.randomUUID() } },
      "raw"
    );
    if (result.status === 400) break;
    assert.equal(result.status, 200);
    projects.push(JSON.parse(result.text));
  }
  assert.ok(projects.length > 70 && projects.length < 80);
  await device.restart();
  assert.deepEqual(await save(), { tasks: [], projects });
});

test("workspace warns on project completion and archive without moving or closing tasks", async (t) => {
  const device = await setup(t);
  const save = await workspaceClient(device);
  const other = await workspaceClient(device);
  const created = await save({ kind: "project", record: project });
  assert.deepEqual(created, { ...project, revision: 1 });
  const open = await other({
    kind: "task",
    record: { ...task, projectId: created.id, due: "2028-02-29" },
  });
  const cancelled = await other({
    kind: "task",
    record: {
      ...task,
      id: crypto.randomUUID(),
      projectId: created.id,
      status: "cancelled",
    },
  });
  const completed = await other({
    kind: "task",
    record: {
      ...task,
      id: crypto.randomUUID(),
      projectId: created.id,
      status: "completed",
    },
  });
  const complete = {
    kind: "project",
    record: { ...created, status: "completed" },
  };
  assert.deepEqual(await save(complete, 409), { open: 1 });
  const extra = await other({
    kind: "task",
    record: { ...task, id: crypto.randomUUID(), projectId: created.id },
  });
  assert.deepEqual(await save({ ...complete, confirmOpen: 1 }, 409), {
    open: 2,
  });
  const done = await save({ ...complete, confirmOpen: 2 });
  assert.deepEqual(done, { ...complete.record, revision: 2 });
  assert.deepEqual((await other()).tasks, [open, cancelled, completed, extra]);
  assert.deepEqual(await other(complete, 409), { current: done });
  const moved = await other({
    kind: "task",
    record: { ...extra, projectId: null },
  });
  const archive = { kind: "project", record: { ...done, archived: true } };
  assert.deepEqual(await save(archive, 409), { open: 1 });
  const archived = await save({ ...archive, confirmOpen: 1 });
  await device.restart();
  assert.deepEqual(await other(), {
    projects: [archived],
    tasks: [
      open,
      cancelled,
      completed,
      { ...extra, projectId: null, revision: 2 },
    ],
  });
  const restored = await save({
    kind: "project",
    record: { ...archived, archived: false, status: "active" },
  });
  assert.deepEqual(restored, { ...created, status: "active", revision: 4 });
  assert.deepEqual((await other()).tasks, [open, cancelled, completed, moved]);
  const finished = await other({
    kind: "task",
    record: { ...moved, status: "completed", completedAt: "fake" },
  });
  assert.equal(
    new Date(finished.completedAt).toISOString(),
    finished.completedAt
  );
  const edited = await other({
    kind: "task",
    record: { ...finished, title: "Edited", completedAt: null },
  });
  assert.equal(edited.completedAt, finished.completedAt);
  const cancelledAfterEdit = await other({
    kind: "task",
    record: { ...edited, status: "cancelled" },
  });
  assert.equal(cancelledAfterEdit.completedAt, null);
});

test("an uncertain save replays its original result across restart without overwriting a later edit", async (t) => {
  const device = await setup(t);
  const save = await workspaceClient(device);
  const command = {
    commandId: crypto.randomUUID(),
    kind: "task",
    record: { ...task, status: "completed" },
  };
  const original = await save(command);
  const changed = await save({
    kind: "task",
    record: { ...original, title: "Updated" },
  });
  await device.restart();
  assert.deepEqual(await save(command), original);
  await save({ ...command, record: changed }, 400);
  assert.deepEqual(await save(), { tasks: [changed], projects: [] });
});

test("workspace rejects duplicate creates and stale edits across devices and runner replacement", async (t) => {
  const device = await setup(t);
  const first = await workspaceClient(device);
  const second = await workspaceClient(device);
  const create = { kind: "task", record: task };
  const saved = await first(create);
  assert.deepEqual(saved, { ...task, revision: 1, completedAt: null });
  assert.deepEqual(await second(create, 409), { current: saved });
  const results = await Promise.all([
    first({ kind: "task", record: { ...saved, title: "New" } }, "raw"),
    second({ kind: "task", record: { ...saved, status: "cancelled" } }, "raw"),
  ]);
  assert.deepEqual(results.map((result) => result.status).sort(), [200, 409]);
  const winner = JSON.parse(
    results.find((result) => result.status === 200).text
  );
  assert.deepEqual(
    winner,
    results[0].status === 200
      ? { ...saved, title: "New", revision: 2 }
      : { ...saved, status: "cancelled", revision: 2 }
  );
  assert.deepEqual(
    JSON.parse(results.find((result) => result.status === 409).text),
    { current: winner }
  );
  await device.restart();
  assert.deepEqual(await second(), { tasks: [winner], projects: [] });
});

test(
  "Chat admits before inference, queues follow-ups and deduplicates across reopen",
  { timeout: 15000 },
  async (t) => {
    const first = Promise.withResolvers<Response>();
    let requests = 0;
    const device = await setup(t, async () =>
      ++requests === 1 ? first.promise : fixture("Second")
    );
    const chat = await chatClient(device);
    const input = { requestId: crypto.randomUUID(), text: "Hello" };
    for (const bad of [
      { ...input, text: " " },
      { ...input, text: "x".repeat(2001) },
      { ...input, requestId: "bad" },
      { ...input, allow: true },
    ])
      await chat(bad, 400);
    await chat(input);
    await chat(input);
    await chat({ ...input, text: "Different" }, 409);
    await chat({ requestId: crypto.randomUUID(), text: "Again" });
    await t.waitFor(async () =>
      assert.partialDeepStrictEqual(await chat(), {
        enabled: true,
        runs: [
          { ...input, status: "running" },
          { text: "Again", status: "queued" },
        ],
      })
    );
    first.resolve(fixture("First"));
    await t.waitFor(async () =>
      assert.equal((await chat()).runs[1].answer, "Second")
    );
    await device.restart();
    await chat(input);
    const { runs } = await chat();
    assert.equal(runs.length, 2);
    assert.partialDeepStrictEqual(runs[0], {
      ...input,
      status: "completed",
      answer: "First",
      usage: { input: 101, output: 17 },
    });
    assert.deepEqual(runs[0].steps, ["Accepted", "Running", "Completed"]);
    assert.deepEqual(runs[1].steps, [
      "Accepted",
      "Queued",
      "Running",
      "Completed",
    ]);
    assert.ok(runs[0].usage.cost > 0);
    assert.ok(Number.isSafeInteger(runs[0].createdAt));
    assert.equal(requests, 2);
  }
);

test(
  "Chat keeps only the newest 20 runs in view without forgetting older request IDs",
  { timeout: 30000 },
  async (t) => {
    let requests = 0;
    const device = await setup(t, async () => fixture(`Answer ${++requests}`));
    const chat = await chatClient(device);
    const first = { requestId: crypto.randomUUID(), text: "First" };
    await chat(first);
    await t.waitFor(
      async () => assert.equal((await chat()).runs[0].answer, "Answer 1"),
      { timeout: 5000 }
    );
    for (let i = 2; i <= 21; i++)
      await chat({ requestId: crypto.randomUUID(), text: `Question ${i}` });
    await t.waitFor(
      async () => assert.equal((await chat()).runs.at(-1).answer, "Answer 21"),
      { timeout: 15000, interval: 100 }
    );
    await chat(first);
    const { runs } = await chat();
    assert.equal(runs.length, 20);
    assert.equal(runs[0].answer, "Answer 2");
    const report = await device()("/workspace?metrics=UTC", {
      [assertion]: await sign(),
    });
    const { last7Days } = JSON.parse(report.text).usage;
    assert.partialDeepStrictEqual(last7Days, {
      calls: 21,
      input: 2121,
      output: 357,
      missing: 0,
    });
    assert.ok(last7Days.cost > 0);
    assert.equal(requests, 21);
  }
);

test(
  "Chat reopens a pending decision and only an approval creates a Workspace task",
  { timeout: 15000 },
  async (t) => {
    let requests = 0;
    const device = await setup(t, async () =>
      fixture(++requests % 2 ? { title: "Plan trip" } : "Finished")
    );
    const chat = await chatClient(device);
    const workspace = await workspaceClient(device);
    for (const allow of [false, true]) {
      const input = { requestId: crypto.randomUUID(), text: "Add a trip" };
      await chat(input);
      const latest = async () => (await chat()).runs.at(-1);
      await t.waitFor(async () =>
        assert.equal((await latest()).status, "waiting")
      );
      const { decision } = await latest();
      assert.equal(decision.title, "Plan trip");
      await device.restart();
      await chat(input);
      assert.deepEqual((await latest()).decision, decision);
      await chat({ decisionId: crypto.randomUUID(), allow: true }, 409);
      assert.deepEqual((await workspace()).tasks, []);
      await chat({ decisionId: decision.id, allow });
      await chat({ decisionId: decision.id, allow: !allow }, 409);
      await t.waitFor(async () =>
        assert.equal((await latest()).status, "completed")
      );
      assert.partialDeepStrictEqual((await latest()).usage, {
        input: 202,
        output: 34,
        partial: false,
      });
      assert.ok(
        (await latest()).steps.includes(allow ? "Task created" : "Task denied")
      );
      assert.deepEqual(
        (await workspace()).tasks.map((item: { title: string }) => item.title),
        allow ? ["Plan trip"] : []
      );
    }
    assert.equal(requests, 4);
  }
);

test("Chat reports partial totals after a second turn without a receipt, even after reopen", async (t) => {
  let requests = 0;
  const device = await setup(t, async () =>
    ++requests === 1
      ? fixture({ title: "Plan trip" })
      : fixture("Skipped", "completed", null)
  );
  const chat = await chatClient(device);
  await chat({ requestId: crypto.randomUUID(), text: "Add a trip" });
  await t.waitFor(async () =>
    assert.equal((await chat()).runs[0].status, "waiting")
  );
  const read = await healthReader(device);
  assert.equal((await read()).services.model.successes, 1);
  await chat({ decisionId: (await chat()).runs[0].decision.id, allow: false });
  await t.waitFor(async () =>
    assert.equal((await chat()).runs[0].status, "completed")
  );
  await device.restart();
  assert.deepEqual((await chat()).runs[0].usage, {
    input: 101,
    output: 17,
    cost: null,
    partial: true,
  });
  const send = device();
  const path = "/workspace?metrics=America%2FNew_York";
  const owner = { [assertion]: await sign(), origin };
  assert.equal((await send(path, {})).status, 401);
  assert.equal((await send(path, owner, "{}")).status, 404);
  assert.equal((await send("/workspace?metrics=invalid", owner)).status, 400);
  const report = await send(path, owner);
  assert.equal(report.status, 200);
  const { usage } = JSON.parse(report.text);
  assert.deepEqual(usage.last7Days, {
    calls: 2,
    missing: 1,
    input: 101,
    output: 17,
    cost: null,
  });
  assert.equal(requests, 2);
  assert.doesNotMatch(report.text, /Add a trip|Plan trip/);
});

test("Chat distinguishes fully cached input from a missing input count", async (t) => {
  const cached = {
    input_tokens_details: { cached_tokens: 100 },
    output_tokens: 8,
  };
  let requests = 0;
  const device = await setup(t, async () =>
    fixture(
      "Done",
      "completed",
      ++requests === 1 ? { ...cached, input_tokens: 100 } : cached
    )
  );
  const chat = await chatClient(device);
  for (const text of ["Complete", "Missing"]) {
    await chat({ requestId: crypto.randomUUID(), text });
    await t.waitFor(async () =>
      assert.partialDeepStrictEqual((await chat()).runs.at(-1), {
        text,
        status: "completed",
      })
    );
  }
  const { runs } = await chat();
  assert.partialDeepStrictEqual(runs[0].usage, {
    input: 100,
    output: 8,
    partial: false,
  });
  assert.ok(runs[0].usage.cost > 0);
  assert.deepEqual(runs[1].usage, {
    input: 0,
    output: 0,
    cost: null,
    partial: true,
  });
  await device.restart();
  const report = await device()("/workspace?metrics=UTC", {
    [assertion]: await sign(),
    origin,
  });
  assert.partialDeepStrictEqual(JSON.parse(report.text).usage.last7Days, {
    calls: 2,
    input: 100,
    output: 16,
    missing: 1,
    cost: null,
  });
});

test("Metrics preserves reported input when output is missing without estimating cost", async (t) => {
  const device = await setup(t, async () =>
    fixture("Done", "completed", { input_tokens: 43 })
  );
  const chat = await chatClient(device);
  await chat({ requestId: crypto.randomUUID(), text: "Partial" });
  await t.waitFor(async () =>
    assert.equal((await chat()).runs[0].status, "completed")
  );
  const report = await device()("/workspace?metrics=UTC", {
    [assertion]: await sign(),
    origin,
  });
  assert.deepEqual(JSON.parse(report.text).usage.last7Days, {
    calls: 1,
    input: 43,
    output: null,
    missing: 1,
    cost: null,
  });
});

test("Chat retains complete receipts when the tool round limit stops the run", async (t) => {
  let requests = 0;
  const device = await setup(t, async () =>
    fixture({ title: `Proposal ${++requests}` })
  );
  const chat = await chatClient(device);
  await chat({ requestId: crypto.randomUUID(), text: "Suggest a task" });
  for (let i = 1; i <= 3; i++) {
    await t.waitFor(async () =>
      assert.equal((await chat()).runs[0].decision?.title, `Proposal ${i}`)
    );
    await chat({
      decisionId: (await chat()).runs[0].decision.id,
      allow: false,
    });
  }
  await t.waitFor(async () =>
    assert.equal((await chat()).runs[0].error, "Chat round limit reached.")
  );
  const { usage } = (await chat()).runs[0];
  assert.partialDeepStrictEqual(usage, {
    input: 303,
    output: 51,
    partial: false,
  });
  assert.ok(usage.cost > 0);
  assert.equal(requests, 3);
});

test("Chat denies an expired approval without a signal instead of parking again", async (t) => {
  let requests = 0;
  const device = await setup(t, async () =>
    fixture(++requests === 1 ? { title: "Plan trip" } : "Finished")
  );
  const chat = await chatClient(device);
  const workspace = await workspaceClient(device);
  await chat({ requestId: crypto.randomUUID(), text: "Add a trip" });
  await t.waitFor(async () =>
    assert.equal((await chat()).runs[0].status, "waiting")
  );
  const { decision } = (await chat()).runs[0];

  // Pi captures Date.now as the Harness clock on open.
  const now = Date.now;
  const clock = t.mock.method(Date, "now", () => now() + 86400000);
  await device.restart();
  clock.mock.restore();
  await t.waitFor(async () =>
    assert.equal((await chat()).runs[0].status, "completed")
  );
  assert.ok((await chat()).runs[0].steps.includes("Task denied"));
  await chat({ decisionId: decision.id, allow: true }, 409);
  assert.deepEqual((await workspace()).tasks, []);
  assert.equal(requests, 2);
});

for (const tool of ["workspace_create_task", "schedules_propose"]) {
  test(`Chat refuses to reopen pending ${tool} with a missing or conflicting gate`, async (t) => {
    let requests = 0;
    const args =
      tool === "schedules_propose"
        ? {
            title: "Plan trip",
            kind: "reminder",
            date: "2099-01-01",
            time: "09:00",
            zone: "UTC",
            daily: false,
          }
        : { title: "Plan trip" };
    const device = await setup(t, async () => {
      requests++;
      return fixture({ tool, args });
    });
    const chat = await chatClient(device);
    await chat({
      requestId: crypto.randomUUID(),
      text: "Add a trip",
      ...(tool === "schedules_propose" && { skills: ["managing-schedules"] }),
    });
    await t.waitFor(async () =>
      assert.equal((await chat()).runs[0].status, "waiting")
    );
    const { decision } = (await chat()).runs[0];

    const prototype: Registry = Object.getPrototypeOf(createRegistry());
    const install = prototype.install;
    const dispatch = t.mock.fn(async () => ({}));
    for (const mode of ["missing", "conflict"]) {
      const mock = t.mock.method(
        prototype,
        "install",
        function (this: Registry, extension: Extension) {
          if (extension.name !== "owner.workspace.v1")
            return install.call(this, extension);
          install.call(this, extension);
          if (mode === "missing") {
            const snapshot = this.snapshot();
            const tools = snapshot.tools;
            t.mock.method(snapshot, "tools", () =>
              tools.call(snapshot).filter((gate) => gate.tool.name !== tool)
            );
            return;
          }
          install.call(this, {
            name: "conflict",
            tools: [
              {
                ...extension.tools!.find((gate) => gate.name === tool)!,
                execute: dispatch,
              },
            ],
          });
        }
      );
      await assert.rejects(
        device.restart(),
        new RegExp(`Missing or conflicting ${tool} gate`)
      );
      mock.mock.restore();
    }
    await device.restart();
    assert.deepEqual((await chat()).runs[0].decision, decision);
    const workspace = await workspaceClient(device);
    assert.deepEqual((await workspace()).tasks, []);
    const schedules = await ownerClient(device, "/schedules");
    assert.partialDeepStrictEqual(await schedules(), {
      records: [],
      deliveries: [],
    });
    assert.equal(dispatch.mock.callCount(), 0);
    assert.equal(requests, 1);
  });
}

test("Chat marks empty and truncated replies failed and retains partial text after reopen", async (t) => {
  let requests = 0;
  const device = await setup(t, async () =>
    ++requests === 1 ? fixture("") : fixture("Partial", "incomplete")
  );
  const chat = await chatClient(device);
  for (const text of ["Empty", "Truncated"]) {
    const input = { requestId: crypto.randomUUID(), text };
    await chat(input);
    await t.waitFor(async () =>
      assert.partialDeepStrictEqual((await chat()).runs.at(-1), {
        ...input,
        status: "failed",
      })
    );
  }
  await device.restart();
  const { runs } = await chat();
  assert.equal(runs[0].answer, undefined);
  assert.partialDeepStrictEqual(runs, [
    { status: "failed", error: "Chat returned an empty answer." },
    {
      status: "failed",
      error: "Chat reached the output limit.",
      answer: "Partial",
    },
  ]);
  for (const run of runs)
    assert.deepEqual(run.steps, ["Accepted", "Running", "Failed"]);
  assert.equal(requests, 2);
});

test("Chat stops queued dispatches on quota failure and remembers the pause across restart", async (t) => {
  let requests = 0;
  const first = Promise.withResolvers<Response>();
  const device = await setup(t, async () =>
    ++requests === 1 ? first.promise : fixture("Unexpected")
  );
  const chat = await chatClient(device);
  const input = { requestId: crypto.randomUUID(), text: "Try" };
  await chat(input);
  await chat({ requestId: crypto.randomUUID(), text: "Queued" });
  first.resolve(
    Response.json({ error: { message: "private diagnostic" } }, { status: 429 })
  );
  const failed = { status: "failed", error: "Provider usage limit reached." };
  await t.waitFor(async () =>
    assert.partialDeepStrictEqual((await chat()).runs, [failed, failed])
  );
  await device.restart();
  await chat(input);
  await chat({ requestId: crypto.randomUUID(), text: "After restart" });
  await t.waitFor(async () =>
    assert.partialDeepStrictEqual((await chat()).runs[2], failed)
  );
  assert.doesNotMatch(JSON.stringify(await chat()), /private diagnostic/);
  assert.equal(requests, 1);
  const save = await workspaceClient(device);
  assert.equal((await save({ kind: "task", record: task })).revision, 1);
});

test("scores reach only the private socket after owner verification and health tracks each league independently", async (t) => {
  const dir = await mkdtemp(`${tmpdir()}/scores-`);
  const socket = `${dir}/api`;
  let reads = 0;
  let leagues: object | undefined;
  const server = createServer((req, res) => {
    reads++;
    assert.equal(req.url, "/scores");
    assert.equal(req.headers[assertion], undefined);
    assert.equal(req.headers.cookie, undefined);
    res.end(JSON.stringify({ games: [], leagues }));
  });
  t.after(async () => {
    if (server.listening) await server[Symbol.asyncDispose]();
    await rm(dir, { recursive: true });
  });
  server.listen(socket);
  await once(server, "listening");
  const device = await setup(t, undefined, undefined, socket);
  const send = device();
  const read = await healthReader(device);
  const owner = { [assertion]: await sign(), origin, cookie: "private" };
  assert.equal((await send("/scores", {})).status, 401);
  assert.equal((await send("/scores", owner, "{}")).status, 404);
  assert.equal((await send("/scores?league=other", owner)).status, 404);
  assert.equal(reads, 0);
  assert.deepEqual(JSON.parse((await send("/scores", owner)).text), {
    games: [],
  });
  assert.equal((await read()).services.nba.at, null);
  const at = Date.now();
  const nba = { observation: { at, durationMs: 12, reason: null } };
  leagues = {
    nba,
    nfl: { observation: { at, durationMs: 7, reason: "quota" } },
  };
  await send("/scores", owner);
  await send("/scores", owner);
  const first = (await read()).services;
  assert.equal(first.nba.total, 1);
  assert.equal(first.nfl.reason, "quota");
  assert.equal(first.nfl.successAt, null);
  leagues = {
    nba: { observation: { at: at - 1, durationMs: 3, reason: "server" } },
    nfl: { observation: { ...nba.observation, at: Date.now() } },
  };
  await send("/scores", owner);
  leagues = {
    nba: { observation: { at: Date.now(), durationMs: 3, reason: "private" } },
  };
  await send("/scores", owner);
  await server[Symbol.asyncDispose]();
  assert.equal((await send("/scores", owner)).status, 503);
  const last = (await read()).services;
  assert.deepEqual(last.nba, first.nba);
  assert.equal(last.nfl.reason, null);
  assert.equal(last.nfl.total, 2);
  assert.equal(last.nfl.successes, 1);
  assert.equal(last.app.reason, "server");
  assert.equal(reads, 5);
});

test("Chat requires owner access, same-origin mutations and explicit activation", async (t) => {
  const send = (await setup(t))();
  const owner = { [assertion]: await sign() };
  assert.deepEqual(JSON.parse((await send("/scores", owner)).text), {
    disabled: true,
  });
  assert.deepEqual(JSON.parse((await send("/skills", owner)).text), []);
  assert.equal((await send("/chat", {})).status, 401);
  assert.equal((await send("/chat", owner, "{}")).status, 403);
  assert.deepEqual(JSON.parse((await send("/chat", owner)).text), {
    enabled: false,
    runs: [],
  });
  assert.equal(
    (
      await send(
        "/chat",
        { ...owner, origin },
        JSON.stringify({
          requestId: crypto.randomUUID(),
          text: "Hello",
        })
      )
    ).status,
    503
  );
});

test("Only the signed owner can list available skill metadata without inference", async (t) => {
  let calls = 0;
  const device = await setup(t, async () => {
    calls++;
    return fixture("Unexpected");
  });
  const send = device();
  const owner = { [assertion]: await sign(), origin };
  assert.equal((await send("/skills", {})).status, 401);
  assert.equal(
    (
      await send("/skills", {
        [assertion]: await sign({ email: "other@example.invalid" }),
      })
    ).status,
    401
  );
  assert.equal((await send("/skills", owner, "{}")).status, 404);
  assert.equal(
    (await send("/skills/managing-work/SKILL.md", owner)).status,
    404
  );
  const response = await send("/skills", owner);
  assert.equal(response.status, 200);
  const catalog = JSON.parse(response.text);
  assert.deepEqual(catalog.map((item: { name: string }) => item.name).sort(), [
    "managing-memory",
    "managing-schedules",
    "managing-work",
    "reviewing-status",
  ]);
  for (const item of catalog) {
    assert.deepEqual(Object.keys(item).sort(), [
      "description",
      "digest",
      "name",
      "version",
    ]);
    assert.match(item.digest, /^[a-f0-9]{64}$/);
  }
  await device.restart();
  assert.deepEqual(JSON.parse((await send("/skills", owner)).text), catalog);
  assert.equal(calls, 0);
});

test("Memory replays a lost reply across restart with current active preferences and rejects distinct stale commands", async (t) => {
  const device = await setup(t);
  const first = await ownerClient(device, "/memory");
  const second = await ownerClient(device, "/memory");
  const id = crypto.randomUUID();
  const add = {
    commandId: crypto.randomUUID(),
    action: "add",
    id,
    revision: 0,
    text: "  Use lists  ",
  };
  const saved = { revision: 1, preferences: [{ id, text: "Use lists" }] };
  assert.deepEqual(await first(add), saved);
  await device.restart();
  assert.deepEqual(await first(add), saved);
  assert.deepEqual(await second(), saved);
  const edit = {
    commandId: crypto.randomUUID(),
    action: "edit",
    id,
    revision: 1,
    text: "Use tables",
  };
  const edited = { revision: 2, preferences: [{ id, text: "Use tables" }] };
  assert.deepEqual(await second(edit), edited);
  assert.deepEqual(
    await first(
      {
        ...add,
        commandId: crypto.randomUUID(),
        id: crypto.randomUUID(),
        revision: 1,
      },
      409
    ),
    edited
  );
  await device.restart();
  assert.deepEqual(await first(), edited);
  assert.deepEqual(await first(add), edited);
  const forget = {
    commandId: crypto.randomUUID(),
    action: "forget",
    id,
    revision: 2,
  };
  const empty = { revision: 3, preferences: [] };
  assert.deepEqual(await first(forget), empty);
  await device.restart();
  for (const retry of [add, edit, forget]) {
    assert.deepEqual(await second(retry), empty);
    assert.deepEqual(
      await second({ ...retry, commandId: crypto.randomUUID() }, 409),
      empty
    );
  }
  assert.deepEqual(await second(), empty);
});

test("Memory rejects ambiguous or invalid changes without writing", async (t) => {
  const save = await ownerClient(await setup(t), "/memory");
  const id = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
  const add = {
    commandId: crypto.randomUUID(),
    id,
    action: "add",
    revision: 0,
    text: "Use lists",
  };
  for (const fields of [
    { id: id.toUpperCase() },
    { id: id.replace("4", "5") },
    { action: "edit" },
    { action: "replace" },
    { extra: true },
    { text: "   " },
    { text: null },
    { text: "x".repeat(501) },
    { commandId: undefined },
    { commandId: "bad" },
    { commandId: id.toUpperCase() },
    { commandId: id.replace("4", "5") },
    { revision: -1 },
    { revision: 0.5 },
    { revision: undefined },
  ])
    await save({ ...add, ...fields }, 400);
  const saved = await save(add);
  await save({ ...add, revision: 1 }, 400);
  await save({ ...add, action: "forget", revision: 1 }, 400);
  await save(
    {
      commandId: crypto.randomUUID(),
      action: "forget",
      id: crypto.randomUUID(),
      revision: 1,
    },
    400
  );
  assert.deepEqual(await save(), saved);
});

test("Memory binds retained command IDs to canonical payloads across restart", async (t) => {
  const device = await setup(t);
  const save = await ownerClient(device, "/memory");
  const add = {
    commandId: crypto.randomUUID(),
    action: "add",
    id: crypto.randomUUID(),
    revision: 0,
    text: " Use lists ",
  };
  const saved = await save(add);
  await device.restart();
  assert.deepEqual(
    await save({
      text: "Use lists",
      revision: 0,
      id: add.id,
      action: "add",
      commandId: add.commandId,
    }),
    saved
  );
  for (const fields of [
    { text: "Use tables" },
    { revision: 1 },
    { id: crypto.randomUUID() },
    { action: "edit" },
  ]) {
    await save({ ...add, ...fields }, 400);
  }
  const empty = await save({
    commandId: crypto.randomUUID(),
    action: "forget",
    id: add.id,
    revision: 1,
  });
  await device.restart();
  await save({ ...add, text: "Use tables" }, 400);
  assert.deepEqual(await save(add), empty);
  assert.deepEqual(await save(), empty);
});

test("Memory allows 100 preferences and still supports edit and forget at capacity", async (t) => {
  const device = await setup(t);
  const save = await ownerClient(device, "/memory");
  const text = "x".repeat(500);
  const preferences = Array.from({ length: 100 }, () => ({
    id: crypto.randomUUID(),
    text,
  }));
  const commands = preferences.map((item, revision) => ({
    commandId: crypto.randomUUID(),
    action: "add",
    revision,
    id: item.id,
    text: ` ${text} `,
  }));
  for (const command of commands) await save(command);
  await save(
    {
      commandId: crypto.randomUUID(),
      action: "add",
      revision: 100,
      id: crypto.randomUUID(),
      text,
    },
    400
  );
  await device.restart();
  assert.deepEqual(await save(), { revision: 100, preferences });
  assert.deepEqual(await save(commands[0], 409), {
    revision: 100,
    preferences,
  });
  assert.deepEqual(await save(commands[84]), { revision: 100, preferences });
  assert.deepEqual(await save(commands[83], 409), {
    revision: 100,
    preferences,
  });
  await save({
    commandId: crypto.randomUUID(),
    action: "edit",
    revision: 100,
    id: preferences[1].id,
    text: "Updated",
  });
  const latest = await save({
    commandId: crypto.randomUUID(),
    action: "forget",
    revision: 101,
    id: preferences[0].id,
  });
  assert.deepEqual(latest, {
    revision: 102,
    preferences: [
      { ...preferences[1], text: "Updated" },
      ...preferences.slice(2),
    ],
  });
});

test("Memory and drafts are unavailable in private bearer mode", async (t) => {
  const db = await startStorage(":memory:", storageToken);
  t.after(db.close);
  const apiToken = crypto.randomUUID();
  const app = await startRunner(db.url, storageToken, {
    mode: "bearer",
    apiToken,
  });
  t.after(app.close);
  const headers = { authorization: `Bearer ${apiToken}` };
  for (const method of ["GET", "POST"]) {
    const path = method === "GET" ? "/chat?drafts" : "/chat";
    assert.equal((await fetch(app.url + path, { method, headers })).status, 404);
    assert.equal(
      (await fetch(app.url + "/memory", { method, headers })).status,
      404
    );
  }
});

test("Memory requires the signed owner and same-origin writes", async (t) => {
  const send = (await setup(t))();
  const owner = { [assertion]: await sign() };
  assert.equal((await send("/memory", {})).status, 401);
  assert.equal(
    (
      await send(
        "/memory",
        { [assertion]: await sign({ email: "other@example.invalid" }), origin },
        "{}"
      )
    ).status,
    401
  );
  assert.equal((await send("/memory", owner, "{}")).status, 403);
  const read = await send("/memory", owner);
  assert.equal(read.status, 200);
  assert.deepEqual(JSON.parse(read.text), { revision: 0, preferences: [] });
});

test("only the signed owner can open the empty workspace and mutations require Origin", async (t) => {
  const send = (await setup(t))();
  const owner = { [assertion]: await sign() };
  assert.equal((await send("/workspace", {})).status, 401);
  assert.equal(
    (
      await send(
        "/workspace",
        { [assertion]: await sign({ email: "other@example.invalid" }), origin },
        "{}"
      )
    ).status,
    401
  );
  assert.equal((await send("/workspace", owner, "{}")).status, 403);
  const read = await send("/workspace", owner);
  assert.equal(read.status, 200);
  assert.deepEqual(JSON.parse(read.text), { tasks: [], projects: [] });
});

test("only the signed owner can load the staged page and script", async (t) => {
  const send = (await setup(t))();
  await stageAssets(t);
  const owner = { [assertion]: await sign() };
  const other = { [assertion]: await sign({ email: "other@example.invalid" }) };
  for (const [path, expected] of [
    ["/", '<script src="/assets/app.js"></script>'],
    ["/assets/app.js", "/* synthetic bundle */"],
  ]) {
    const result = await send(path, owner);
    assert.equal(result.status, 200);
    assert.equal(result.text, expected);
    assert.equal((await send(path, other)).status, 401);
    assert.equal((await send(path, {})).status, 401);
  }
});

test("two independently signed devices share one owner submission", async (t) => {
  const device = await setup(t);
  const write = await device()(
    "/requests",
    { [assertion]: await sign(), origin },
    '{"requestId":"shared"}'
  );
  assert.equal(write.status, 200);
  assert.equal(JSON.parse(write.text).status, "done");
  const read = await device()("/requests/shared", {
    [assertion]: await sign(),
  });
  assert.equal(read.status, 200);
  assert.deepEqual(JSON.parse(read.text), JSON.parse(write.text));
});

test("even signed requests need the exact host and any supplied Origin; mutations always need Origin", async (t) => {
  const send = (await setup(t))();
  const headers = { [assertion]: await sign() };
  const foreign = origin + ".evil.invalid";
  for (const extra of [
    { host: "127.0.0.1" },
    { host: "app.example.invalid:443" },
    { origin: foreign },
    { origin: "null" },
  ]) {
    assert.equal(
      (await send("/requests/unknown", { ...headers, ...extra })).status,
      403
    );
  }
  for (const extra of [{}, { origin: foreign }, { origin: "null" }]) {
    assert.equal(
      (
        await send(
          "/requests",
          { ...headers, ...extra },
          '{"requestId":"blocked"}'
        )
      ).status,
      403
    );
  }
  assert.equal((await send("/requests/blocked", headers)).status, 404);
});

test("assets and APIs reject missing, forged, incomplete and non-owner identities", async (t) => {
  const send = (await setup(t))();
  const forged = await sign({}, (await generateKeyPair("RS256")).privateKey);
  for (const path of [
    "/",
    "/assets/app.js",
    "/requests/shared",
    "/v1/storage",
    "/events",
  ]) {
    const response = await send(path, {
      "cf-access-authenticated-user-email": browser.BROWSER_OWNER_EMAIL,
      authorization: `Bearer ${storageToken}`,
    });
    assert.equal(response.status, 401);
    assert.equal(response.text, "{}");
  }
  for (const token of [
    "invalid",
    forged,
    await sign({ iss: "https://other.cloudflareaccess.com" }),
    await sign({ aud: ["other"] }),
    await sign({ email: "other@example.invalid" }),
    await sign({ type: "org" }),
    await sign({ exp: undefined }),
    await sign({ nbf: undefined }),
    await sign({ nbf: Math.floor(Date.now() / 1000) + 30 }),
  ]) {
    assert.equal(
      (
        await send(
          "/requests",
          { [assertion]: token, origin },
          '{"requestId":"blocked"}'
        )
      ).status,
      401
    );
  }
});

test("keep-alive rechecks expiry and loss of assertion after edge logout; reconnect needs fresh identity", async (t) => {
  const device = await setup(t);
  const send = device();
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
  const headers = { [assertion]: await sign(), origin };
  assert.equal(
    (await send("/requests", headers, '{"requestId":"existing"}')).status,
    200
  );
  const path = "/requests/existing";
  const logout = await send(path, {});
  assert.equal(logout.reused, true);
  assert.equal(logout.status, 401);
  t.mock.timers.tick(60_000);
  const expired = await send(path, headers);
  assert.equal(expired.reused, true);
  assert.equal(expired.status, 401);
  const reconnect = device();
  assert.equal((await reconnect(path, headers)).status, 401);
  assert.equal(
    (await reconnect(path, { [assertion]: await sign() })).status,
    200
  );
});

test("invalid or mixed authentication fails before opening storage", async () => {
  await assert.rejects(
    startRunner("invalid", storageToken, authFromEnv({ API_TOKEN: "  " })),
    /Bearer token required/
  );
  for (const settings of [
    {},
    { API_TOKEN: storageToken },
    { API_TOKEN: "private", BROWSER_ORIGIN: "" },
    { ...browser, API_TOKEN: "private" },
    { ...browser, API_TOKEN: "" },
    ...Object.keys(browser).map((key) => ({ ...browser, [key]: undefined })),
    { ...browser, BROWSER_AUDIENCE: " " },
    { ...browser, BROWSER_OWNER_EMAIL: "*" },
    { ...browser, BROWSER_ISSUER: "http://team.cloudflareaccess.com" },
    {
      ...browser,
      BROWSER_ISSUER: "https://team.cloudflareaccess.com.evil.invalid",
    },
    {
      ...browser,
      BROWSER_ISSUER: "https://evil.invalid/path/team.cloudflareaccess.com",
    },
    { ...browser, BROWSER_ORIGIN: "http://app.example.invalid" },
    { ...browser, BROWSER_ORIGIN: "https://app.example.invalid/path" },
  ]) {
    await assert.rejects(
      async () => startRunner("invalid", storageToken, authFromEnv(settings)),
      /runner authentication/i
    );
  }
});
