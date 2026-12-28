import { openNodeSqliteDatabase } from '@earendil-works/pi-durable/storage/sqlite/node';
import { bearerVerifier, body, HttpError, serve } from './http.ts';
import { requestLimit } from './protocol.ts';
import { openSyntheticStore } from './synthetic.ts';

export async function startStorage(path: string, token: string, port?: number, host?: string) {
  const protocol = await openSyntheticStore(await openNodeSqliteDatabase(path));
  const service = await serve(
    bearerVerifier(token),
    async (req) => {
      if (req.method !== 'POST' || req.url !== '/v1/storage') throw new HttpError(404);
      return protocol.handle(await body(req, requestLimit));
    },
    port,
    host,
  );
  return {
    url: service.url,
    effectCount: protocol.effectCount,
    async close() {
      await service.close();
      await protocol.close();
    },
  };
}

if (import.meta.main) {
  const service = await startStorage(
    process.env.DB_PATH ?? 'storage.sqlite',
    process.env.STORAGE_TOKEN!,
    Number(process.env.PORT ?? 8787),
    process.env.HOST,
  );
  console.log(service.url);
}
