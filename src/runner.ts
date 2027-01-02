import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai/models";
import {
  fauxAssistantMessage,
  fauxProvider,
} from "@earendil-works/pi-ai/providers/faux";
import {
  AgentDoc,
  createRegistry,
  Harness,
  ROOT_CONVERSATION_ID,
} from "@earendil-works/pi-durable";
import { readFile } from "node:fs/promises";
import { createHash } from "node:crypto";
import { changeDraft, readDrafts } from "./drafts.ts";
import { get, type IncomingMessage } from "node:http";
import { fileURLToPath } from "node:url";
import { setTimeout as delay } from "node:timers/promises";
import { body, HttpError, serve } from "./http.ts";
import { Health, httpReason } from "./health.ts";
import {
  authFromEnv,
  createRunnerVerifier,
  type RunnerAuthSettings,
} from "./access.ts";
import { connect, type RunnerOwnership } from "./remote.ts";
import { saveWorkspace, workspace } from "./workspace.ts";
import { memory, saveMemory } from "./memory.ts";
import { loadSkills } from "./runtime-skills.ts";
import { chatProvider, readUsage, type ChatConfig } from "./chat-provider.ts";
import { Temporal } from "@js-temporal/polyfill";
import { firstReportingDay } from "./schedule-time.ts";
import { openChat } from "./chat.ts";
import { workspaceExtension } from "./chat-approval.ts";
import {
  readJobMetrics,
  readSchedules,
  saveSchedule,
  scheduleExtension,
} from "./schedules.ts";
import type { SkillCatalog } from "./chat-skills.ts";

function validRequestId(value: unknown): value is string {
  return typeof value === "string" && /^[A-Za-z0-9_-]{1,64}$/.test(value);
}

async function openSession(
  url: string,
  token: string,
  owner: RunnerOwnership,
  health: Health,
  draftOwner: string | undefined,
  chatConfig?: ChatConfig,
  skills?: SkillCatalog
) {
  let harness: Harness;
  const registry = createRegistry();
  const extension = workspaceExtension(() => harness, !!chatConfig, skills, draftOwner);
  registry.install(extension);
  // Approval gates live inside these exact tools, not in separately selectable hooks.
  for (const expected of extension.tools ?? []) {
    const owners = registry
      .snapshot()
      .tools()
      .filter(({ tool }) => tool.name === expected.name);
    if (
      owners.length !== 1 ||
      owners[0].extension !== extension ||
      owners[0].tool !== expected
    ) {
      throw new Error(`Missing or conflicting ${expected.name} gate`);
    }
  }
  let chat: Awaited<ReturnType<typeof openChat>>;
  const scheduler = scheduleExtension(() => chat.read());
  registry.install(scheduler.extension);
  const storage = await connect(url, token, owner, health);
  const models = createModels();
  const faux = fauxProvider();
  async function respond() {
    // Fail fast on a known outage. Only the storage transaction can produce an effect.
    try {
      if (!(await storage.conversation(ROOT_CONVERSATION_ID, context)))
        throw new Error("Missing root");
    } catch (error) {
      await storage.close(context);
      throw error;
    }
    faux.appendResponses([respond]);
    return fauxAssistantMessage("Synthetic response");
  }
  faux.setResponses([respond]);
  models.setProvider(faux.provider);
  const provider = chatProvider(chatConfig, () => harness, health);
  models.setProvider(provider);
  harness = await Harness.open(
    storage,
    {
      models,
      registry,
      settings: {
        extensions: [],
        compaction: { enabled: false },
        // Pi also uses this policy to recover interrupted synthetic checks in verification mode.
        retry: chatConfig ? { enabled: false, maxRetries: 0 } : undefined,
        stream: { maxRetries: 0 },
        afterFailedRun: "continue",
        toolExecution: "sequential",
        followUpMode: "one-at-a-time",
      },
    },
    context
  );
  try {
    const root = await harness.root(context, {
      agent: { model: { provider: "faux", modelId: "faux-1" }, extensions: [] },
    });
    const selected = (await harness.snapshot(AgentDoc, root.id, context))
      ?.extensions;
    const agent = await root.agent(context);
    if (
      (selected !== undefined &&
        (!Array.isArray(selected) || selected.length)) ||
      agent.extensions.length ||
      agent.tools.length
    ) {
      throw new Error("Synthetic conversation must be tool-free");
    }
    chat = await openChat(harness, storage, !!chatConfig, extension, skills);
    if (!chat.paused) scheduler.resume(harness);
    return { harness, root, storage, chat };
  } catch (error) {
    await harness.close(context);
    throw error;
  }
}

export async function startRunner(
  storageUrl: string,
  storageToken: string,
  settings: RunnerAuthSettings,
  port?: number,
  host?: string,
  chatConfig?: ChatConfig,
  scoresSocket?: string
) {
  const verify = createRunnerVerifier(settings, storageToken);
  const draftOwner = settings.browser && createHash("sha256")
    .update(JSON.stringify([settings.browser.issuer, settings.browser.email]))
    .digest("hex");
  const health = new Health();
  let skills: SkillCatalog | undefined;
  if (settings.mode === "browser" && chatConfig) {
    try {
      skills = loadSkills(
        fileURLToPath(new URL("../runtime-skills", import.meta.url))
      );
    } catch {
      // Invalid or absent packages grant no activation. Pending pins pause recovery, not owner records.
      skills = undefined;
    }
  }
  const owner: RunnerOwnership = {};
  const stop = new AbortController();
  const open = () =>
    openSession(
      storageUrl,
      storageToken,
      owner,
      health,
      draftOwner,
      settings.mode === "browser" ? chatConfig : undefined,
      skills
    );
  let active: Awaited<ReturnType<typeof openSession>> | undefined =
    await open();
  let failures = 0;
  async function supervise() {
    while (!stop.signal.aborted) {
      if (active) {
        const end = await active.harness.closed;
        active = undefined;
        if (end.kind === "closed") return;
      }
      if (failures >= 5) return;
      await delay(250 * 2 ** failures++, undefined, {
        signal: stop.signal,
      }).catch(() => {});
      if (stop.signal.aborted) return;
      try {
        active = await open();
        if (stop.signal.aborted) await active.harness.close(context);
      } catch (error) {
        if (
          error instanceof HttpError &&
          error.status < 500 &&
          ![408, 429].includes(error.status)
        )
          return;
      }
    }
  }

  // Limit admissions before Pi batches them. Never split a storage transaction.
  let tail = Promise.resolve();
  let queued = 0;

  const service = await serve(
    verify,
    async (req) => {
      if (
        settings.mode === "browser" &&
        req.method === "GET" &&
        req.url === "/workspace?health"
      )
        return health.report();
      if (
        req.method === "GET" &&
        req.url &&
        (req.url === "/" || /^\/assets\/[\w.-]+\.(css|js)$/.test(req.url))
      ) {
        const file = req.url === "/" ? "/index.html" : req.url;
        const type = file.endsWith(".js")
          ? "text/javascript"
          : file.endsWith(".css")
            ? "text/css"
            : "text/html";
        try {
          return new Response(await readFile(`public${file}`), {
            headers: { "content-type": type },
          });
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code === "ENOENT")
            throw new HttpError(404);
          throw error;
        }
      }
      if (
        settings.mode === "browser" &&
        req.method === "GET" &&
        req.url === "/scores"
      ) {
        if (!scoresSocket) return { disabled: true };
        const response = await new Promise<IncomingMessage>(
          (resolve, reject) => {
            get(
              {
                socketPath: scoresSocket,
                path: "/scores",
                agent: false,
                signal: AbortSignal.timeout(5500),
              },
              resolve
            ).on("error", reject);
          }
        );
        if (response.statusCode !== 200) {
          response.destroy();
          throw new HttpError(503);
        }
        const board = await body(response, 512 * 1024).catch(() => {
          throw new HttpError(503);
        });
        for (const league of ["nba", "nfl"] as const)
          health.league(league, board?.leagues?.[league]?.observation);
        return board;
      }
      const session = active;
      if (!session) throw new HttpError(503);
      const { root, storage } = session;
      if (
        settings.mode === "browser" &&
        req.url === "/skills" &&
        req.method === "GET"
      ) {
        return skills?.list() ?? [];
      }
      const isWorkspace =
        settings.mode === "browser" && req.url === "/workspace";
      if (
        settings.mode === "browser" &&
        req.method === "GET" &&
        req.url?.startsWith("/workspace?metrics=")
      ) {
        const zone = new URLSearchParams(
          req.url.slice("/workspace?".length)
        ).get("metrics")!;
        const now = Date.now();
        let day;
        try {
          if (!/^[A-Za-z][\w.+/-]{0,79}$/.test(zone)) throw new RangeError();
          day =
            Temporal.Instant.fromEpochMilliseconds(now).toZonedDateTimeISO(
              zone
            );
        } catch {
          throw new HttpError(400);
        }
        const period = {
          todayStart: day.startOfDay().epochMilliseconds,
          windowStart: firstReportingDay(day.toPlainDate()).toZonedDateTime(
            zone
          ).epochMilliseconds,
          now,
        };
        const [usage, jobs] = await Promise.all([
          readUsage(session.harness, period),
          readJobMetrics(session.harness, period),
        ]);
        return { now, usage, jobs };
      }
      const isChat = settings.mode === "browser" && req.url === "/chat";
      const isMemory = settings.mode === "browser" && req.url === "/memory";
      const isSchedules =
        settings.mode === "browser" && req.url === "/schedules";
      const history =
        settings.mode === "browser" &&
        req.url?.match(/^\/schedules\?page=([1-9]\d{0,14})$/);
      if ((isSchedules || history) && req.method === "GET") {
        return {
          ...(await readSchedules(
            session.harness,
            history ? Number(history[1]) : 0
          )),
          paused: !!session.chat.paused,
        };
      }
      if (isMemory && req.method === "GET") {
        return (
          (await session.harness.snapshot(memory, context)) ??
          memory.definition.initial()
        );
      }
      if (isChat && req.method === "GET") return session.chat.read();
      if (draftOwner && req.method === "GET" && req.url === "/chat?drafts")
        return readDrafts(session.harness, draftOwner);
      if (isWorkspace && req.method === "GET") {
        return (
          (await session.harness.snapshot(workspace, context)) ??
          workspace.definition.initial()
        );
      }
      if (req.method === "GET" && req.url?.startsWith("/requests/")) {
        const requestId = req.url.slice("/requests/".length);
        if (!validRequestId(requestId)) throw new HttpError(404);
        const record = await storage.submissionByRequest(
          ROOT_CONVERSATION_ID,
          requestId,
          context
        );
        if (!record) throw new HttpError(404);
        return record;
      }
      const isBrowserCommand = isWorkspace || isChat || isMemory || isSchedules;
      if (
        req.method !== "POST" ||
        (!isBrowserCommand && req.url !== "/requests")
      )
        throw new HttpError(404);
      const input = await body(req, isBrowserCommand ? 16 * 1024 : 1024);
      const requestId = input?.requestId;
      if (
        !isBrowserCommand &&
        (!validRequestId(requestId) || Object.keys(input).length !== 1)
      )
        throw new HttpError(400);
      if (queued >= 64) throw new HttpError(503);
      queued++;
      const result = tail.then(async () => {
        if (active !== session) throw new HttpError(503);
        if (isBrowserCommand) {
          const save = isSchedules
            ? saveSchedule
            : isMemory
              ? saveMemory
              : saveWorkspace;
          const saved = isChat
            ? draftOwner && input && typeof input === "object" && "draft" in input
              ? await changeDraft(session.harness, draftOwner, input)
              : await session.chat.submit(input)
            : await save(session.harness, input);
          failures = 0;
          return saved;
        }
        // Pi resumes the entire harness on submission, including paused Chat work.
        if (session.chat.paused) throw new HttpError(409);
        const submission = await root.submit(
          { type: "input", content: "Synthetic request", requestId },
          context
        );
        await submission.wait(context);
        const record = await storage.submissionByRequest(
          ROOT_CONVERSATION_ID,
          requestId,
          context
        );
        if (record?.status !== "done") throw new HttpError(503);
        failures = 0;
        return record;
      });
      tail = result.then(
        () => {},
        () => {}
      );
      return result.finally(() => queued--);
    },
    port,
    host,
    (req, status, duration) => {
      if (
        settings.mode !== "browser" ||
        req.url === "/workspace?health" ||
        req.url === "/" ||
        req.url?.startsWith("/assets/")
      )
        return;
      if (status >= 400 && status < 500) return;
      health.record("app", duration, status >= 500 ? httpReason(status) : null);
    }
  );
  const supervision = supervise();
  return {
    url: service.url,
    async close() {
      stop.abort();
      await service.close();
      await active?.chat.close();
      await active?.harness.close(context);
      await supervision;
    },
  };
}

if (import.meta.main) {
  const runner = await startRunner(
    process.env.STORAGE_URL ?? "http://127.0.0.1:8787",
    process.env.STORAGE_TOKEN!,
    authFromEnv(process.env),
    Number(process.env.PORT ?? 3000),
    process.env.HOST,
    process.env.CHAT_ENABLED === "1" && process.env.OPENAI_API_KEY
      ? { apiKey: process.env.OPENAI_API_KEY }
      : undefined,
    process.env.SCORES_SOCKET
  );
  console.log(runner.url);
}
