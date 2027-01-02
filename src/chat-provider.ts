import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import {
  lazyStream,
  type Message,
  type Provider,
  type Usage,
} from "@earendil-works/pi-ai";
import { openaiProvider } from "@earendil-works/pi-ai/providers/openai";
import { defineDoc, type Harness } from "@earendil-works/pi-durable";
import type { ReportingWindow } from "./schedule-time.ts";
import { httpReason, type Health, type Reason } from "./health.ts";

export type ChatConfig = { apiKey: string; fetch?: typeof fetch };

export const chatModel = { provider: "openai", modelId: "gpt-5.4-mini" };
export const maxTurns = 3;
const maxOutputTokens = 1024;

export const chatErrors = {
  stream: "Chat stream failed. Try again in a minute.",
  auth: "Provider authentication failed.",
  quota: "Provider usage limit reached.",
  budget: "Chat budget exhausted.",
  rounds: "Chat round limit reached.",
  input: "Chat request exceeds the input limit.",
};

// Local safety ceiling, not a claim about the organization's remaining credits.
// No automatic refill: a restart or a new calendar month can't authorize spending.
type PauseReason = "auth" | "quota" | "stream";
const initialMicros = 1_000_000;
const budget = defineDoc<{
  remainingMicros: number;
  pause?: { until: number; reason: PauseReason };
}>({
  kind: "owner.chat.budget",
  version: 1,
  scope: "session",
  initial: () => ({ remainingMicros: initialMicros }),
  checkpointWhen: () => true,
});
// 32 KiB of request data at $0.75/M, 1024 output at $4.50/M, plus framing headroom.
const reserve = 40_000;

type Receipt = {
  id: string;
  at: number;
  input?: number;
  output?: number;
  cost?: number;
};
// Pi's conversation usage is cumulative. Keep only the dated dispatches needed for local periods.
const usageLog = defineDoc<{
  calls: Receipt[];
  next: number;
  incompleteThrough?: number;
}>({
  kind: "owner.chat.usage",
  version: 1,
  scope: "session",
  initial: () => ({ calls: [], next: 0 }),
  checkpointWhen: (_, __, info) => info.deltasSinceBase >= 31,
});

export async function readUsage(
  harness: Harness,
  { todayStart, windowStart, now }: ReportingWindow
) {
  const log = await harness.snapshot(usageLog, context);
  const legacy = !log && !!(await harness.snapshot(budget, context));
  function period(start: number) {
    let calls = 0,
      missing = 0;
    let input: number | null = null,
      output: number | null = null;
    let cost: number | null = 0;
    for (const call of log?.calls ?? []) {
      if (call.at < start || call.at > now) continue;
      calls++;
      if (call.cost === undefined) missing++;
      if (call.input !== undefined) input = (input ?? 0) + call.input;
      if (call.output !== undefined) output = (output ?? 0) + call.output;
      cost = cost !== null && call.cost !== undefined ? cost + call.cost : null;
    }
    const partial =
      legacy ||
      (log?.incompleteThrough !== undefined && log.incompleteThrough >= start);
    if (!calls && !partial) input = output = 0;
    return {
      calls,
      input,
      output,
      missing,
      cost: partial ? null : cost,
      ...(partial && { partial }),
    };
  }
  return {
    model: chatModel.modelId,
    today: period(todayStart),
    last7Days: period(windowStart),
  };
}

export function inputTokens(usage: Usage) {
  return usage.input + usage.cacheRead + usage.cacheWrite;
}

export function completeReceipt(usage: Usage) {
  return inputTokens(usage) > 0 && usage.output > 0;
}

function recentTurns(messages: Message[]) {
  const last = messages.findLastIndex((m) => m.role === "user");
  if (
    last < 0 ||
    messages.slice(last).filter((m) => m.role === "assistant").length >=
      maxTurns
  ) {
    throw Error(chatErrors.rounds);
  }
  // Never split a tool call from its result or drop the initial instructions/tools.
  let start = last;
  let bytes = 0;
  for (let i = last; i >= 0; i--) {
    bytes += Buffer.byteLength(JSON.stringify(messages[i]));
    if (bytes > 16_384) break;
    if (messages[i].role === "user") start = i;
  }
  return [
    ...messages.slice(0, start).filter((m) => m.role === "system"),
    ...messages.slice(start),
  ];
}

function modelReason(code: unknown): Reason | undefined {
  switch (code) {
    case "insufficient_quota":
    case "usage_limit_reached":
    case "billing_hard_limit_reached":
      return "quota";
    case "rate_limit_exceeded":
      return "rate-limit";
    case "invalid_api_key":
    case "authentication_error":
    case "permission_denied":
    case "invalid_authentication":
      return "auth";
    case "server_error":
    case "internal_server_error":
      return "server";
    case "invalid_request_error":
    case "context_length_exceeded":
      return "request";
  }
}

function nonempty(text: unknown) {
  return typeof text === "string" && text.trim().length > 0;
}

function validOutputItem(item: unknown): item is { type: string } {
  if (!item || typeof item !== "object" || !("type" in item)) return false;
  if (item.type === "reasoning")
    return "summary" in item && Array.isArray(item.summary);
  if (item.type === "function_call")
    return (
      "call_id" in item &&
      nonempty(item.call_id) &&
      "name" in item &&
      nonempty(item.name) &&
      "arguments" in item &&
      nonempty(item.arguments)
    );
  return (
    item.type === "message" &&
    "content" in item &&
    Array.isArray(item.content) &&
    item.content.length > 0 &&
    item.content.every(
      (part) =>
        (part?.type === "output_text" && nonempty(part.text)) ||
        (part?.type === "refusal" && nonempty(part.refusal))
    )
  );
}

// Named SSE errors and HTTP errors can be consumed by the SDK before Pi sees
// the code. Inspect bounded frames inline, without teeing or draining the stream.
function observeBody(response: Response, fail: (reason: Reason) => void) {
  if (!response.body || (!response.ok && ![400, 429].includes(response.status)))
    return response;
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let pending = "";
  function inspect(text: string) {
    try {
      const payload = JSON.parse(text);
      const error = payload?.error ?? payload;
      const reason = modelReason(error?.code) ?? modelReason(error?.type);
      if (reason && (response.ok || reason !== "request")) fail(reason);
    } catch {
      // A missing or malformed code cannot override the HTTP/stream result.
    }
  }
  return new Response(
    new ReadableStream({
      async pull(controller) {
        try {
          const { value, done } = await reader.read();
          if (done) {
            if (!response.ok) inspect(pending);
            controller.close();
            return;
          }
          pending += decoder.decode(value, { stream: true });
          if (response.ok) {
            const frames = pending.split(/\r?\n\r?\n/);
            pending = frames.pop()!;
            for (const frame of frames) {
              if (/^event: *error\s*$/m.test(frame))
                inspect(frame.match(/^data: *(.*)$/m)?.[1] ?? "");
            }
          }
          pending = pending.slice(-8192);
          controller.enqueue(value);
        } catch (error) {
          fail("transport");
          controller.error(error);
        }
      },
      cancel: (reason) => reader.cancel(reason),
    }),
    response
  );
}

export function chatProvider(
  config: ChatConfig | undefined,
  session: () => Harness,
  health?: Health
): Provider<"openai-responses"> {
  const openai = openaiProvider();
  const stream: Provider<"openai-responses">["streamSimple"] = (
    model,
    transcript,
    options
  ) => {
    async function* generate() {
      if (!config?.apiKey || model.id !== chatModel.modelId)
        throw Error("Chat is not configured.");
      const messages = recentTurns(transcript.messages);
      const harness = session();
      let failure = "Chat request failed.";
      let reserved = false;
      let start = 0;
      let beforePause: { duration: number; at: number } | undefined;
      let outcome: Reason = "transport";
      let validResponse = false;
      const callId = crypto.randomUUID();
      let streaming = false;
      let validReceipt = false;
      let input: number | undefined, output: number | undefined;
      async function pause(reason: PauseReason) {
        beforePause ??= { duration: performance.now() - start, at: Date.now() };
        streaming = false;
        failure = chatErrors[reason];
        await harness.commit(async (tx) => {
          (await tx.doc(budget)).pause = { until: Date.now() + 60_000, reason };
        }, context);
      }
      const events = openai.streamSimple(
        model,
        { ...transcript, messages },
        {
          ...options,
          apiKey: config.apiKey,
          maxRetries: 0,
          maxTokens: maxOutputTokens,
          cacheRetention: "none",
          signal: AbortSignal.any([
            AbortSignal.timeout(45_000),
            ...(options?.signal ? [options.signal] : []),
          ]),
          async onPayload(payload, target) {
            const body =
              (await options?.onPayload?.(payload, target)) ?? payload;
            return {
              ...(body as object),
              max_output_tokens: maxOutputTokens,
              parallel_tool_calls: false,
              store: false,
            };
          },
          async onProviderStreamEvent(data) {
            const event = data as {
              type?: string;
              code?: string;
              response?: {
                status?: string;
                output?: unknown[];
                error?: { code?: string };
                usage?: {
                  input_tokens: number;
                  output_tokens: number;
                  input_tokens_details?: { cached_tokens?: number };
                };
              };
            };
            if (
              event?.type === "response.completed" ||
              event?.type === "response.incomplete" ||
              event?.type === "response.failed"
            ) {
              validResponse =
                event.type.slice("response.".length) ===
                  event.response?.status &&
                !event.response?.error &&
                Array.isArray(event.response?.output) &&
                event.response.output.every(validOutputItem) &&
                event.response.output.some((item) => item.type !== "reasoning");
              const raw = event.response?.usage;
              const cached = raw?.input_tokens_details?.cached_tokens ?? 0;
              input =
                raw &&
                Number.isSafeInteger(raw.input_tokens) &&
                raw.input_tokens >= 0
                  ? raw.input_tokens
                  : undefined;
              output =
                raw &&
                Number.isSafeInteger(raw.output_tokens) &&
                raw.output_tokens >= 0
                  ? raw.output_tokens
                  : undefined;
              validReceipt =
                event.type !== "response.failed" &&
                input !== undefined &&
                input > 0 &&
                output !== undefined &&
                output > 0 &&
                Number.isSafeInteger(cached) &&
                cached >= 0 &&
                cached <= input;
            }
            if (event?.type !== "error" && event?.type !== "response.failed")
              return;
            const code =
              event.type === "error" ? event.code : event.response?.error?.code;
            outcome = modelReason(code) ?? "server";
            if (outcome === "quota" || outcome === "rate-limit")
              await pause("quota");
            if (outcome === "auth") await pause("auth");
          },
          async fetch(url, init) {
            if (
              reserved ||
              String(url) !== "https://api.openai.com/v1/responses" ||
              typeof init?.body !== "string" ||
              Buffer.byteLength(init.body) > 32_768
            ) {
              failure = chatErrors.input;
              throw Error(failure);
            }
            const blocked = await harness.commit(async (tx) => {
              const funds = await tx.doc(budget);
              if (funds.pause && funds.pause.until > Date.now())
                return funds.pause.reason;
              if (funds.remainingMicros < reserve) return "budget";
              const log = await tx.doc(usageLog);
              const at = Date.now();
              if (!log.calls.length && funds.remainingMicros < initialMicros)
                log.incompleteThrough = at;
              // Overwrite one slot rather than shifting every record in a durable delta.
              const prior = log.calls[log.next];
              if (prior)
                log.incompleteThrough = Math.max(
                  log.incompleteThrough ?? 0,
                  prior.at
                );
              log.calls[log.next] = { id: callId, at };
              log.next = (log.next + 1) % 512;
              funds.remainingMicros -= reserve;
              return null;
            }, context);
            if (blocked) {
              failure = chatErrors[blocked];
              throw Error(failure);
            }
            reserved = true;
            start = performance.now();
            const response = await (config.fetch ?? fetch)(url, {
              ...init,
              redirect: "error",
            });
            streaming = response.ok;
            outcome = response.ok ? "invalid" : httpReason(response.status);
            if ([401, 403, 429].includes(response.status)) {
              await pause(response.status === 429 ? "quota" : "auth");
            }
            return health
              ? observeBody(response, (reason) => {
                  outcome = reason;
                })
              : response;
          },
        }
      );
      for await (const event of events) {
        if (reserved && (event.type === "done" || event.type === "error")) {
          const success =
            event.type === "done" &&
            validResponse &&
            event.message.content.some((part) =>
              part.type === "text"
                ? nonempty(part.text)
                : part.type === "toolCall" &&
                  nonempty(part.id) &&
                  nonempty(part.name) &&
                  !part.argumentsError
            );
          health?.record(
            "model",
            beforePause?.duration ?? performance.now() - start,
            success ? null : outcome,
            beforePause?.at
          );
        }
        if (event.type === "error") {
          // Named SSE errors can be consumed by the SDK before Pi sees the provider code.
          if (streaming) await pause("stream");
          event.error.errorMessage = failure;
        }
        if ((event.type === "done" || event.type === "error") && reserved) {
          const usage = event.type === "done" ? event.message.usage : undefined;
          // Normalization alone cannot distinguish missing input from fully cached input.
          if (usage && !validReceipt) {
            usage.input =
              usage.cacheRead =
              usage.cacheWrite =
              usage.output =
              usage.totalTokens =
                0;
            usage.cost = {
              input: 0,
              output: 0,
              cacheRead: 0,
              cacheWrite: 0,
              total: 0,
            };
          }
          // A missing receipt, interruption or crash leaves the full reservation charged.
          if (input !== undefined || output !== undefined) {
            await harness.commit(async (tx) => {
              const call = (await tx.doc(usageLog)).calls.findLast(
                (item) => item.id === callId
              );
              if (call && input !== undefined) call.input = input;
              if (call && output !== undefined) call.output = output;
              if (
                usage &&
                completeReceipt(usage) &&
                Number.isFinite(usage.cost.total) &&
                usage.cost.total > 0
              ) {
                if (call) call.cost = usage.cost.total;
                const funds = await tx.doc(budget);
                funds.remainingMicros +=
                  reserve - Math.ceil(usage.cost.total * 1_000_000);
              }
            }, context);
          }
        }
        yield event;
      }
    }
    return lazyStream(
      model,
      async () => generate(),
      undefined,
      options?.signal
    );
  };
  return {
    id: openai.id,
    name: openai.name,
    baseUrl: openai.baseUrl,
    getModels: () =>
      openai.getModels().filter((m) => m.id === chatModel.modelId),
    auth: {
      apiKey: {
        name: "Chat",
        async resolve() {
          return config?.apiKey
            ? { auth: { apiKey: config.apiKey } }
            : undefined;
        },
      },
    },
    stream: (model, transcript, options) =>
      stream(model, transcript, { signal: options?.signal }),
    streamSimple: stream,
  };
}
