import { BACKGROUND_CONTEXT as context } from '@earendil-works/chord/context';
import { createModels } from '@earendil-works/pi-ai/models';
import { fauxAssistantMessage, fauxProvider } from '@earendil-works/pi-ai/providers/faux';
import { createRegistry, Harness, ROOT_CONVERSATION_ID } from '@earendil-works/pi-durable';
import { readFile } from 'node:fs/promises';
import { body, HttpError, serve } from './http.ts';
import { connect } from './remote.ts';

function validRequestId(value: unknown): value is string {
  return typeof value === 'string' && /^[A-Za-z0-9_-]{1,64}$/.test(value);
}

export async function startRunner(
  storageUrl: string,
  storageToken: string,
  apiToken: string,
  port?: number,
  host?: string,
) {
  if (!apiToken?.trim() || !storageToken?.trim() || apiToken === storageToken)
    throw new Error('Distinct API and storage tokens required');
  const storage = await connect(storageUrl, storageToken);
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
  const root = await harness.root(context, {
    agent: { model: { provider: 'faux', modelId: 'faux-1' } },
  });
  harness.resume();

  const service = await serve(
    apiToken,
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
      if (req.method === 'GET' && req.url?.startsWith('/requests/')) {
        const requestId = req.url.slice('/requests/'.length);
        if (!validRequestId(requestId)) throw new HttpError(404);
        const record = await storage.submissionByRequest(ROOT_CONVERSATION_ID, requestId, context);
        if (!record) throw new HttpError(404);
        return record;
      }
      if (req.method !== 'POST' || req.url !== '/requests') throw new HttpError(404);
      const input = await body(req, 1024);
      const requestId = input?.requestId;
      if (!validRequestId(requestId) || Object.keys(input).length !== 1) throw new HttpError(400);
      const submission = await root.submit(
        { type: 'input', content: 'Synthetic request', requestId },
        context,
      );
      await submission.wait(context);
      const record = await storage.submissionByRequest(ROOT_CONVERSATION_ID, requestId, context);
      if (record?.status !== 'done') throw new HttpError(503);
      return record;
    },
    port,
    host,
  );
  return {
    url: service.url,
    async close() {
      await service.close();
      await harness.close(context);
    },
  };
}

if (import.meta.main) {
  const runner = await startRunner(
    process.env.STORAGE_URL ?? 'http://127.0.0.1:8787',
    process.env.STORAGE_TOKEN!,
    process.env.API_TOKEN!,
    Number(process.env.PORT ?? 3000),
    process.env.HOST,
  );
  console.log(runner.url);
}
