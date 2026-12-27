import { createServer, type IncomingMessage } from 'node:http';
import { once } from 'node:events';
import { authorized, encode, HttpError } from './wire.ts';
export { body, HttpError } from './wire.ts';

export async function serve(
  token: string,
  handle: (req: IncomingMessage) => Promise<unknown>,
  port = 0,
  host = '127.0.0.1',
) {
  if (!token?.trim()) throw new Error('Bearer token required');
  const server = createServer({ requestTimeout: 10000 }, async (req, res) => {
    res.setHeader('content-type', 'application/json');
    res.setHeader('cache-control', 'no-store');
    try {
      if (!authorized(req.headers.authorization, token)) throw new HttpError(401);
      const result = await handle(req);
      if (result instanceof Response) {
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
