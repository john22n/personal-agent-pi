import { createServer, type IncomingMessage } from 'node:http';
import { once } from 'node:events';
import { authorized, encode, HttpError } from './wire.ts';
export { body, HttpError } from './wire.ts';

export const uuidV4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

export function bearerVerifier(token: string) {
  if (!token?.trim()) throw new Error('Bearer token required');
  return (req: IncomingMessage) => authorized(req.headers.authorization, token);
}

export async function serve(
  verify: (req: IncomingMessage) => boolean | Promise<boolean>,
  handle: (req: IncomingMessage) => Promise<unknown>,
  port = 0,
  host = '127.0.0.1',
  observe?: (req: IncomingMessage, status: number, durationMs: number) => void,
) {
  const server = createServer({ requestTimeout: 10000 }, async (req, res) => {
    res.setHeader('content-type', 'application/json');
    res.setHeader('cache-control', 'no-store');
    try {
      if (!await verify(req)) throw new HttpError(401);
      if (observe) {
        const start = performance.now();
        res.once('finish', () => observe(req, res.statusCode, performance.now() - start));
      }
      const result = await handle(req);
      if (result instanceof Response) {
        res.statusCode = result.status;
        res.setHeader('content-type', result.headers.get('content-type')!);
        res.setHeader('x-content-type-options', 'nosniff');
        res.end(await result.bytes());
        return;
      }
      res.end(encode(result));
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
