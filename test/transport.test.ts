import test from "node:test";
import assert from "node:assert/strict";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import {
  createSession,
  type EntryId,
  ROOT_CONVERSATION_ID as id,
  StorageRequestError,
} from "@earendil-works/pi-durable";
import { startStorage } from "./backend.ts";
import { connect } from "../src/remote.ts";
import { Health } from "../src/health.ts";
import { proxy } from "./proxy.ts";
import { bearerVerifier, body, serve } from "../src/http.ts";

test("only authenticated ownership transfer fences an earlier runner", async (t) => {
  const token = crypto.randomUUID();
  const service = await startStorage(":memory:", token);
  t.after(service.close);
  const first = await connect(service.url, token);
  await assert.rejects(connect(service.url, "wrong"), /401/);
  await first.mintId();
  const replacement = await connect(service.url, token);
  await assert.rejects(
    first.commit(
      [[{ type: "conversation", value: { id } }]],
      () => assert.fail(),
      context
    ),
    /409/
  );
  assert.equal(await replacement.conversation(id, context), undefined);
});

test("ID blocks survive owner rotation and a superseded runner cannot renew", async (t) => {
  const token = crypto.randomUUID();
  const service = await startStorage(":memory:", token);
  t.after(service.close);
  const owner = {};
  const first = await connect(service.url, token, owner);
  const ids = await Promise.all(
    Array.from({ length: 65 }, () => first.mintId())
  );
  assert.equal(new Set(ids).size, ids.length);
  const renewed = await connect(service.url, token, owner);
  assert.ok((await renewed.mintId()) > Math.max(...ids));
  await assert.rejects(first.conversation(id, context), /409/);
  const replacement = await connect(service.url, token);
  await assert.rejects(connect(service.url, token, owner), /409/);
  assert.ok((await replacement.mintId()) > Math.max(...ids));
});

test("health rejects partial storage records without changing what reads return", async (t) => {
  const health = new Health();
  let value: unknown = "fence";
  t.mock.method(globalThis, "fetch", async () => Response.json({ value }));
  const remote = await connect("http://localhost", "token", undefined, health);
  value = { id: 1 };
  assert.deepEqual(
    await remote.submissionByRequest(id, "example", context),
    value
  );
  assert.equal(health.report().services.storage.reason, "invalid");
  value = { items: [{ id: 1 }] };
  for (const scan of [
    remote.scanTasks,
    remote.scanEntries,
    remote.scanSubmissions,
  ]) {
    assert.deepEqual(
      await scan({ conversationId: id }, 1, undefined, context),
      value
    );
    assert.equal(health.report().services.storage.reason, "invalid");
  }
  await remote.scanConversations({}, 1, undefined, context);
  assert.equal(health.report().services.storage.reason, null);
  for (const [next, reason] of [
    [null, "invalid"],
    [[], "invalid"],
    ["cursor", "invalid"],
    [{ offset: 1 }, null],
  ] as const) {
    value = { items: [], next };
    assert.deepEqual(await remote.scanTasks({}, 1, undefined, context), value);
    assert.equal(health.report().services.storage.reason, reason);
  }
});

test("health recognizes successful entry reads with a commit sequence", async (t) => {
  const token = crypto.randomUUID();
  const service = await startStorage(":memory:", token);
  t.after(service.close);
  const health = new Health();
  const remote = await connect(service.url, token, undefined, health);
  await remote.commit(
    [[{ type: "conversation", value: { id } }]],
    () => {},
    context
  );
  const entry = {
    id: await remote.mintId<EntryId>(),
    conversationId: id,
    kind: "note",
  };
  await remote.commit([[{ type: "entry", value: entry }]], () => {}, context);
  assert.deepEqual((await remote.entry(entry.id, context))?.entry, entry);
  assert.equal(health.report().services.storage.reason, null);
});

test("a delayed receipt cannot expose a reserved ID that is already stored", async (t) => {
  const token = crypto.randomUUID();
  const service = await startStorage(":memory:", token);
  t.after(service.close);
  let candidate: Promise<number> | undefined;
  const network = await proxy(service.url, (body) => {
    // The server has committed, but the adapter has not received its receipt yet.
    if (JSON.parse(body).method === "commit") candidate = remote.mintId();
    return false;
  });
  t.after(network.close);
  const remote = await connect(network.url, token, {});
  const first = await remote.mintId<typeof id>();
  const explicit = (first + 1) as typeof id;
  const result = await remote.commit(
    [[{ type: "conversation", value: { id: explicit } }]],
    () => {},
    context
  );
  assert.equal(result.stored, 1);
  assert.ok(candidate);
  assert.ok((await candidate) > explicit);
});

test("a lost commit receipt replays once with a stable ID; changed payload is rejected", async (t) => {
  const token = crypto.randomUUID();
  const service = await startStorage(":memory:", token);
  t.after(service.close);
  const attempts: string[] = [];
  const transport = await proxy(
    service.url,
    (body) => JSON.parse(body).method === "commit" && attempts.push(body) === 1
  );
  t.after(transport.close);
  const health = new Health();
  const remote = await connect(transport.url, token, undefined, health);
  const seqs: number[] = [];
  const result = await remote.commit(
    [[{ type: "conversation", value: { id } }]],
    (_, seq) => seqs.push(seq),
    context
  );
  assert.equal(result.stored, 1);
  assert.equal(seqs.length, 1);
  assert.equal(attempts.length, 2);
  assert.equal(attempts[0], attempts[1]);
  const { storage } = health.report().services;
  assert.equal(storage.total, 3); // Claim, dropped commit response, replay.
  assert.equal(storage.successes, 2);
  assert.equal(storage.reason, null);
  const changed = JSON.parse(attempts[0]);
  changed.args[0][0][0].value.id = 500;
  const conflict = await fetch(service.url + "/v1/storage", {
    method: "POST",
    headers: { authorization: `Bearer ${token}` },
    body: JSON.stringify(changed),
  });
  assert.equal(conflict.status, 409);
  assert.deepEqual(
    (await remote.scanConversations({}, 10, undefined, context)).items,
    [{ id }]
  );
});

test("an unsupported page size fails only the read, not the Pi session", async (t) => {
  const token = crypto.randomUUID();
  const service = await startStorage(":memory:", token);
  t.after(service.close);
  const remote = await connect(service.url, token);
  await remote.commit(
    [[{ type: "conversation", value: { id } }]],
    () => {},
    context
  );
  const session = createSession(remote);
  t.after(() => session.close(context));
  const scan = (limit: number) =>
    session.commit((tx) => tx.scanConversations({}, limit), context);
  await assert.rejects(scan(0), StorageRequestError);
  await assert.rejects(scan(1025), StorageRequestError);
  assert.deepEqual((await scan(1024)).items, [{ id }]);
});

test("a scan over 4 MiB can be retried with a smaller page in the same session", async (t) => {
  const token = crypto.randomUUID();
  const service = await startStorage(":memory:", token);
  t.after(service.close);
  const remote = await connect(service.url, token);
  await remote.commit(
    [[{ type: "conversation", value: { id } }]],
    () => {},
    context
  );
  const data = "x".repeat(900 * 1024);
  for (let i = 0; i < 5; i++) {
    const value = {
      id: await remote.mintId<EntryId>(),
      conversationId: id,
      kind: "note",
      data,
    };
    const result = await remote.commit(
      [[{ type: "entry", value }]],
      () => {},
      context
    );
    assert.equal(result.stored, 1);
  }
  const session = createSession(remote);
  t.after(() => session.close(context));
  const scan = (limit: number) =>
    session.commit(
      (tx) => tx.scanEntries({ conversationId: id }, limit),
      context
    );
  await assert.rejects(scan(5), StorageRequestError);
  assert.equal((await scan(4)).items.length, 4);
});

test("oversize calls fail before any batch is stored; concurrent scans never see partial batches", async (t) => {
  const token = crypto.randomUUID();
  const service = await startStorage(":memory:", token);
  t.after(service.close);
  const remote = await connect(service.url, token);
  const write = { type: "conversation", value: { id } } as const;
  const entry = {
    id: await remote.mintId<EntryId>(),
    conversationId: id,
    kind: "note",
    data: "界".repeat(350000),
  };
  await assert.rejects(
    remote.commit(
      [[write], [{ type: "entry", value: entry }]],
      () => assert.fail(),
      context
    ),
    /413/
  );
  await assert.rejects(
    remote.commit(Array(129).fill([write]), () => assert.fail(), context),
    /413/
  );
  await assert.rejects(
    remote.commit(
      [[write], Array(1024).fill(write)],
      () => assert.fail(),
      context
    ),
    /413/
  );
  const scan = () => remote.scanConversations({}, 10, undefined, context);
  assert.deepEqual((await scan()).items, []);
  const second = await remote.mintId<typeof id>();
  const [before, committed, after] = await Promise.all([
    scan(),
    remote.commit(
      [[write, { type: "conversation", value: { id: second } }]],
      () => {},
      context
    ),
    scan(),
  ]);
  assert.equal(committed.stored, 1);
  for (const page of [before, after])
    assert.ok([0, 2].includes(page.items.length));
  assert.deepEqual((await scan()).items, [{ id }, { id: second }]);
});

test("a mismatched receipt never signals durability", async (t) => {
  const token = crypto.randomUUID();
  const broken = await serve(bearerVerifier(token), async (req) => {
    const rpc = await body(req, 4096);
    if (rpc.method === "claim") return { value: crypto.randomUUID() };
    return {
      value: {
        batchId: crypto.randomUUID(),
        kind: "stored",
        stored: 1,
        seqs: [1],
      },
    };
  });
  t.after(broken.close);
  const health = new Health();
  const remote = await connect(broken.url, token, undefined, health);
  await assert.rejects(
    remote.commit(
      [[{ type: "conversation", value: { id } }]],
      () => assert.fail(),
      context
    ),
    /Invalid receipt/
  );
  assert.equal(health.report().services.storage.reason, "invalid");
});
