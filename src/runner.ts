import { BACKGROUND_CONTEXT as context } from '@earendil-works/chord/context';
import { createModels } from '@earendil-works/pi-ai/models';
import { fauxAssistantMessage, fauxProvider } from '@earendil-works/pi-ai/providers/faux';
import { createRegistry, Harness, ROOT_CONVERSATION_ID } from '@earendil-works/pi-durable';
import { readFile } from 'node:fs/promises';
import { setTimeout as delay } from 'node:timers/promises';
import { body, HttpError, serve } from './http.ts';
import { authFromEnv, createRunnerVerifier, type RunnerAuthSettings } from './access.ts';
import { connect, type RunnerOwnership } from './remote.ts';
import { saveWorkspace, workspace } from './workspace.ts';

function validRequestId(value: unknown): value is string {
  return typeof value === 'string' && /^[A-Za-z0-9_-]{1,64}$/.test(value);
}

async function openSession(url: string, token: string, owner: RunnerOwnership) {
  const storage = await connect(url, token, owner);
  const models = createModels();
  const faux = fauxProvider();
  async function respond() {
    // Fail fast on a known outage. Only the storage transaction can produce an effect.
    try {
      if (!(await storage.conversation(ROOT_CONVERSATION_ID, context))) throw new Error('Missing root');
    } catch (error) {
      await storage.close(context);
      throw error;
    }
    faux.appendResponses([respond]);
    return fauxAssistantMessage('Synthetic response');
  }
  faux.setResponses([respond]);
  models.setProvider(faux.provider);
  const harness = await Harness.open(storage, { models, registry: createRegistry() }, context);
  try {
    const root = await harness.root(context, {
      agent: { model: { provider: 'faux', modelId: 'faux-1' } },
    });
    harness.resume();
    return { harness, root, storage };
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
) {
  const verify = createRunnerVerifier(settings, storageToken);
  const owner: RunnerOwnership = {};
  const stop = new AbortController();
  let active: Awaited<ReturnType<typeof openSession>> | undefined = await openSession(storageUrl, storageToken, owner);
  let failures = 0;
  async function supervise() {
    while (!stop.signal.aborted) {
      if (active) {
        const end = await active.harness.closed;
        active = undefined;
        if (end.kind === 'closed') return;
      }
      if (failures >= 5) return;
      await delay(250 * 2 ** failures++, undefined, { signal: stop.signal }).catch(() => {});
      if (stop.signal.aborted) return;
      try {
        active = await openSession(storageUrl, storageToken, owner);
        if (stop.signal.aborted) await active.harness.close(context);
      } catch (error) {
        if (error instanceof HttpError && error.status < 500 && ![408, 429].includes(error.status)) return;
      }
    }
  }

  // Limit admissions before Pi batches them. Never split a storage transaction.
  let tail = Promise.resolve();
  let queued = 0;

  const service = await serve(
    verify,
    async (req) => {
      if (req.method === 'GET' && req.url && (req.url === '/' || /^\/assets\/[\w.-]+\.(css|js)$/.test(req.url))) {
        const file = req.url === '/' ? '/index.html' : req.url;
        const type = file.endsWith('.js') ? 'text/javascript' : file.endsWith('.css') ? 'text/css' : 'text/html';
        try {
          return new Response(await readFile(`public${file}`), { headers: { 'content-type': type } });
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code === 'ENOENT') throw new HttpError(404);
          throw error;
        }
      }
      const session = active;
      if (!session) throw new HttpError(503);
      const { root, storage } = session;
      const isWorkspace = settings.mode === 'browser' && req.url === '/workspace';
      if (isWorkspace && req.method === 'GET') {
        return await session.harness.snapshot(workspace, context) ?? workspace.definition.initial();
      }
      if (req.method === 'GET' && req.url?.startsWith('/requests/')) {
        const requestId = req.url.slice('/requests/'.length);
        if (!validRequestId(requestId)) throw new HttpError(404);
        const record = await storage.submissionByRequest(ROOT_CONVERSATION_ID, requestId, context);
        if (!record) throw new HttpError(404);
        return record;
      }
      if (req.method !== 'POST' || (!isWorkspace && req.url !== '/requests')) throw new HttpError(404);
      const input = await body(req, isWorkspace ? 16 * 1024 : 1024);
      const requestId = input?.requestId;
      if (!isWorkspace && (!validRequestId(requestId) || Object.keys(input).length !== 1)) throw new HttpError(400);
      if (queued >= 64) throw new HttpError(503);
      queued++;
      const result = tail.then(async () => {
        if (active !== session) throw new HttpError(503);
        if (isWorkspace) {
          const saved = await saveWorkspace(session.harness, input);
          failures = 0;
          return saved;
        }
        const submission = await root.submit(
          { type: 'input', content: 'Synthetic request', requestId },
          context,
        );
        await submission.wait(context);
        const record = await storage.submissionByRequest(ROOT_CONVERSATION_ID, requestId, context);
        if (record?.status !== 'done') throw new HttpError(503);
        failures = 0;
        return record;
      });
      tail = result.then(() => {}, () => {});
      return result.finally(() => queued--);
    },
    port,
    host,
  );
  const supervision = supervise();
  return {
    url: service.url,
    async close() {
      stop.abort();
      await service.close();
      await active?.harness.close(context);
      await supervision;
    },
  };
}

if (import.meta.main) {
  const runner = await startRunner(
    process.env.STORAGE_URL ?? 'http://127.0.0.1:8787',
    process.env.STORAGE_TOKEN!,
    authFromEnv(process.env),
    Number(process.env.PORT ?? 3000),
    process.env.HOST,
  );
  console.log(runner.url);
}
