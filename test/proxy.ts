import { createServer } from 'node:http';
import { once } from 'node:events';
import { text } from 'node:stream/consumers';

// Drop only after the upstream has sent a complete success response.
export async function proxy(upstream: string, drop: (body: string) => boolean) {
  const server = createServer(async (req, res) => {
    try {
      const body = await text(req);
      const response = await fetch(upstream + req.url, {
        method: 'POST',
        body,
        headers: { authorization: req.headers.authorization! },
      });
      const result = await response.text();
      if (response.ok && drop(body)) res.destroy();
      else res.writeHead(response.status).end(result);
    } catch {
      res.destroy();
    }
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  if (typeof address === 'string' || !address) throw new Error('Missing address');
  return { url: `http://127.0.0.1:${address.port}`, close: () => server[Symbol.asyncDispose]() };
}
