import type { Context } from "@earendil-works/chord/context";
import {
  StorageRequestError,
  type Id,
  type Storage,
  type Seq,
} from "@earendil-works/pi-durable";
import { HttpError } from "./http.ts";
import { httpReason, type Health, type Reason } from "./health.ts";

export interface RunnerOwnership {
  fence?: string;
  pendingRenewalFence?: string;
}

function validCredential(value: string | undefined): value is string {
  return typeof value === "string" && /^[!-~]+$/.test(value);
}

type Receipt = { seqs: Seq[]; stored: number; kind: string; refused: string };

const integer = Number.isSafeInteger;

function validReservation(start: number, end: number, last: number) {
  return integer(start) && start > last && integer(end) && end >= start;
}

function validFence(value: unknown, expected?: unknown) {
  return expected === undefined
    ? typeof value === "string" && value.length > 0
    : value === expected;
}

function object(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

function validTaskState(state: unknown) {
  if (!object(state)) return false;
  switch (state.status) {
    case "pending":
    case "running":
    case "sleeping":
      return "checkpoint" in state;
    case "waiting":
      return (
        "checkpoint" in state &&
        Array.isArray(state.on) &&
        state.on.every(integer) &&
        (state.policy === "any" ||
          state.policy === "allSettled" ||
          state.policy === "failFast")
      );
    case "completing":
    case "terminal": {
      const result = state.outcome;
      if (!object(result)) return false;
      switch (result.status) {
        case "completed":
          return "result" in result;
        case "aborted":
          return true;
        case "orphaned":
          return typeof result.reason === "string";
        case "failed":
        case "faulted":
          return (
            object(result.error) && typeof result.error.message === "string"
          );
      }
    }
  }
  return false;
}

// Validate the required fields of Pi's wire records for observation only.
function validRecord(method: keyof Storage, item: unknown) {
  if (!object(item) || !integer(item.id)) return false;
  if (method === "conversation" || method === "scanConversations") return true;
  if (
    method === "document" ||
    method === "findDocument" ||
    method === "scanDocuments"
  ) {
    const scope = item.scope;
    if (
      !object(scope) ||
      typeof item.kind !== "string" ||
      !integer(item.createdAt)
    )
      return false;
    if (scope.kind === "session") return true;
    if (scope.kind === "task") return integer(scope.taskId);
    return (
      scope.kind === "conversation" &&
      integer(scope.conversationId) &&
      (item.history === "latest" || item.history === "rewindable") &&
      (item.fork === "current" ||
        item.fork === "initial" ||
        (item.history === "rewindable" && item.fork === "asOf"))
    );
  }
  if (!integer(item.conversationId)) return false;
  switch (method) {
    case "entry":
    case "scanEntries":
      return typeof item.kind === "string";
    case "findLatestHeadMarker":
      return typeof item.kind === "string" && integer(item.head);
    case "task":
    case "scanTasks":
      return (
        typeof item.kind === "string" &&
        Number.isFinite(item.version) &&
        "input" in item &&
        typeof item.background === "boolean" &&
        typeof item.abortRequested === "boolean" &&
        validTaskState(item.state)
      );
    case "submission":
    case "submissionByRequest":
    case "scanSubmissions": {
      const { type, status } = item;
      if (type !== "input" && type !== "write" && type !== "continue")
        return false;
      if (status === "queued") return type !== "continue";
      if (status === "placed")
        return type === "continue" || (type === "input" && integer(item.entry));
      if (status === "unanswered") return typeof item.reason === "string";
      return (
        status === "done" &&
        (type === "continue" || integer(item.entry)) &&
        (type === "write" || integer(item.answer))
      );
    }
    default:
      return false;
  }
}

function validReceipt(result: Receipt, length: number) {
  return (
    Array.isArray(result?.seqs) &&
    result.seqs.length === result.stored &&
    result.seqs.every(
      (seq, i) => Number.isSafeInteger(seq) && (!i || seq > result.seqs[i - 1])
    ) &&
    ((result.kind === "stored" && result.stored === length) ||
      (result.kind === "refused" &&
        result.stored < length &&
        typeof result.refused === "string"))
  );
}

export async function connect(
  url: string,
  token: string,
  runner?: RunnerOwnership,
  health?: Health
): Promise<Storage> {
  const endpoint = URL.parse(url);
  const local =
    endpoint && ["127.0.0.1", "[::1]", "localhost"].includes(endpoint.hostname);
  if (
    !endpoint ||
    endpoint.href !== `${endpoint.origin}/` ||
    (endpoint.protocol !== "https:" &&
      !(local && endpoint.protocol === "http:"))
  ) {
    throw new Error(
      "Expected an HTTPS storage origin or local loopback HTTP origin"
    );
  }
  const rpc = `${endpoint.origin}/v1/storage`;
  if (!validCredential(token)) throw new Error("Invalid storage token");
  const headers = new Headers({ authorization: `Bearer ${token}` });
  if (!local) {
    const { CF_ACCESS_CLIENT_ID: id, CF_ACCESS_CLIENT_SECRET: secret } =
      process.env;
    if (!validCredential(id) || !validCredential(secret)) {
      throw new Error(
        "Remote storage requires CF_ACCESS_CLIENT_ID and CF_ACCESS_CLIENT_SECRET"
      );
    }
    headers.set("CF-Access-Client-Id", id);
    headers.set("CF-Access-Client-Secret", secret);
  }
  let closed = false;
  let fence = runner?.fence;
  async function call<T>(
    method: keyof Storage | "claim" | "renew" | "reserveIds",
    args: unknown[],
    signal?: AbortSignal
  ): Promise<T> {
    if (closed) throw new Error("Storage closed");
    const batchId = method === "commit" ? crypto.randomUUID() : undefined;
    const body = JSON.stringify({ method, args, fence, batchId });
    // Only a missing single record may be encoded as an empty object.
    function outcome(
      reply: Awaited<ReturnType<Response["json"]>>
    ): Reason | null {
      if (!reply || typeof reply !== "object" || Array.isArray(reply))
        return "invalid";
      if (reply.failure) return "server";
      if (reply.invalid !== undefined) return "request";
      const value = reply.value;
      if (method === "claim" || method === "renew")
        return validFence(value, args[0]) ? null : "invalid";
      if (method === "mintId")
        return Number.isSafeInteger(value) ? null : "invalid";
      if (method === "reserveIds")
        return Array.isArray(value) &&
          value.length === 2 &&
          validReservation(value[0], value[1], last)
          ? null
          : "invalid";
      if (method === "commit") {
        if (
          value?.batchId !== batchId ||
          !Array.isArray(args[0]) ||
          !validReceipt(value, args[0].length)
        )
          return "invalid";
        return value.kind === "refused" ? "request" : null;
      }
      if (method.startsWith("scan"))
        return Array.isArray(value?.items) &&
          (value.next === undefined || object(value.next)) &&
          value.items.every((item: unknown) => validRecord(method, item))
          ? null
          : "invalid";
      if (value === undefined && !Object.keys(reply).length) return null;
      if (method === "entry")
        return validRecord(method, value?.entry) &&
          Number.isSafeInteger(value.commitSeq)
          ? null
          : "invalid";
      if (method === "document")
        return validRecord(method, value?.record) &&
          Number.isSafeInteger(value.version) &&
          Number.isSafeInteger(value.deltasSinceBase) &&
          object(value.value)
          ? null
          : "invalid";
      return validRecord(method, value) ? null : "invalid";
    }
    async function send() {
      const timeout = AbortSignal.timeout(5000);
      const start = performance.now();
      let reason: Reason | null = "transport";
      try {
        const response = await fetch(rpc, {
          method: "POST",
          redirect: "error",
          headers,
          body,
          signal: signal ? AbortSignal.any([timeout, signal]) : timeout,
        });
        if (!response.ok) {
          reason = httpReason(response.status);
          if (
            response.status === 413 &&
            method !== "commit" &&
            method !== "mintId" &&
            method !== "claim"
          ) {
            throw new StorageRequestError("Read exceeds storage limits");
          }
          throw new HttpError(response.status);
        }
        const reply = await response.json();
        if (health) reason = outcome(reply);
        return reply;
      } catch (error) {
        if (error instanceof SyntaxError) reason = "invalid";
        throw error;
      } finally {
        health?.record("storage", performance.now() - start, reason);
      }
    }
    const reply = await send().catch((error) => {
      if (!batchId || (error instanceof HttpError && error.status < 500))
        throw error;
      return send();
    });
    if (reply.failure) throw new Error(reply.failure);
    if (reply.invalid !== undefined)
      throw new StorageRequestError(reply.invalid);
    if (batchId && reply.value?.batchId !== batchId)
      throw new Error("Invalid receipt ID");
    return reply.value;
  }
  function read<K extends Exclude<keyof Storage, "publishing">>(method: K) {
    return (...args: unknown[]) => {
      const context = args.pop() as Context;
      return call<Awaited<ReturnType<Storage[K]>>>(
        method,
        args,
        context.abortSignal
      );
    };
  }
  if (runner && fence) {
    runner.pendingRenewalFence ??= crypto.randomUUID();
    if (
      !validFence(
        await call("renew", [runner.pendingRenewalFence]),
        runner.pendingRenewalFence
      )
    )
      throw new Error("Invalid renewal");
    fence = runner.pendingRenewalFence;
    runner.pendingRenewalFence = undefined;
  } else {
    fence = await call<string>("claim", []);
    if (!validFence(fence)) throw new Error("Missing ownership fence");
  }
  if (runner) runner.fence = fence;

  // Reservations belong to this Session. Never reuse the remainder after a rotation.
  let next = 1,
    last = 0;
  let reservation: Promise<void> | undefined;
  // Pi serializes commits, but it may mint while a receipt is still in flight.
  let writing: Promise<unknown> | undefined;
  return {
    async commit(batches, receive) {
      const receipt = call<Receipt>("commit", [batches]);
      if (runner) writing = receipt;
      const result = await receipt;
      if (!validReceipt(result, batches.length)) {
        closed = true;
        writing = undefined;
        throw new Error("Invalid receipt");
      }
      // An explicit record ID can advance the floor past unused reserved IDs.
      if (runner) {
        for (const batch of batches.slice(0, result.stored)) {
          for (const write of batch) {
            const id =
              "value" in write
                ? write.value.id
                : "record" in write
                  ? write.record.id
                  : write.id;
            next = Math.max(next, id + 1);
          }
        }
        writing = undefined;
      }
      result.seqs.forEach((seq, index) => receive(index, seq));
      return result.kind === "stored"
        ? { kind: "stored", stored: result.stored }
        : {
            kind: "refused",
            stored: result.stored,
            refused: new Error(result.refused),
          };
    },
    async mintId<I extends Id<string>>() {
      if (!runner) return call<I>("mintId", []);
      while (writing || next > last) {
        if (closed) throw new Error("Storage closed");
        if (writing) {
          await writing;
          continue;
        }
        reservation ??= call<[number, number]>("reserveIds", []).then(
          ([start, end]) => {
            if (!validReservation(start, end, last))
              throw new Error("Invalid ID reservation");
            next = Math.max(next, start);
            last = end;
            reservation = undefined;
          }
        );
        await reservation;
      }
      if (closed) throw new Error("Storage closed");
      return next++ as I;
    },
    conversation: read("conversation"),
    scanConversations: read("scanConversations"),
    entry: read("entry"),
    scanEntries: read("scanEntries"),
    findLatestHeadMarker: read("findLatestHeadMarker"),
    task: read("task"),
    scanTasks: read("scanTasks"),
    submission: read("submission"),
    scanSubmissions: read("scanSubmissions"),
    submissionByRequest: read("submissionByRequest"),
    document: read("document"),
    scanDocuments: read("scanDocuments"),
    findDocument: read("findDocument"),
    async close() {
      closed = true;
    },
  };
}
