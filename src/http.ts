import { createServer, type IncomingMessage } from 'node:http';
import { once } from 'node:events';
import { timingSafeEqual } from 'node:crypto';

export class HttpError extends Error {
  readonly status: number;
  constructor(status: number) {
    super(`HTTP ${status}`);
    this.status = status;
  }
}

export async function body(req: IncomingMessage, limit: number) {
  const chunks: Buffer[] = [];
  let bytes = 0;
  for await (const chunk of req) {
    bytes += chunk.length;
    if (bytes > limit) throw new HttpError(413);
    chunks.push(chunk);
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString());
  } catch {
    throw new HttpError(400);
  }
}

export async function serve(
  token: string,
  handle: (req: IncomingMessage) => Promise<unknown>,
  port = 0,
  host = '127.0.0.1',
) {
  if (!token?.trim()) throw new Error('Bearer token required');
  const expected = Buffer.from(`Bearer ${token}`);
  const server = createServer({ requestTimeout: 10000 }, async (req, res) => {
    res.setHeader('content-type', 'application/json');
    res.setHeader('cache-control', 'no-store');
    try {
      const auth = Buffer.from(req.headers.authorization ?? '');
      if (auth.length !== expected.length || !timingSafeEqual(auth, expected)) throw new HttpError(401);
      const result = await handle(req);
      if (result instanceof Response) {
        res.setHeader('content-type', result.headers.get('content-type')!);
        res.setHeader('x-content-type-options', 'nosniff');
        res.end(await result.bytes());
        return;
      }
      const json = JSON.stringify(result);
      if (Buffer.byteLength(json) > 4 * 1024 * 1024) throw new HttpError(413);
      res.end(json);
    } catch (error) {
      res.writeHead(error instanceof HttpError ? error.status : 503).end('{}');
    }
  });
  server.maxConnections = 64;
  server.listen(port, host);
  await once(server, 'listening');
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('TCP required');
  return { url: `http://${host}:${address.port}`, close: () => server[Symbol.asyncDispose]() };
}
