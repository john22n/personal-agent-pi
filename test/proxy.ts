import { createServer } from 'node:http';
import { once } from 'node:events';
import { text } from 'node:stream/consumers';

// Inject faults only after the upstream has sent a complete success response.
export async function proxy(upstream: string, fault: (body: string) => boolean | number) {
  let requests = 0;
  const server = createServer(async (req, res) => {
    requests++;
    try {
      const body = await text(req);
      const response = await fetch(upstream + req.url, {
        method: 'POST',
        body,
        headers: { authorization: req.headers.authorization! },
      });
      const result = await response.text();
      const failure = response.ok && fault(body);
      if (failure === true) res.destroy();
      else if (typeof failure === 'number') res.writeHead(failure).end('{}');
      else res.writeHead(response.status).end(result);
    } catch {
      res.destroy();
    }
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  if (typeof address === 'string' || !address) throw new Error('Missing address');
  return {
    url: `http://127.0.0.1:${address.port}`,
    get requests() { return requests; },
    close: () => server[Symbol.asyncDispose](),
  };
}
