import { build } from 'esbuild';
import { Miniflare } from 'miniflare';
import config from '../wrangler.json' with { type: 'json' };

let bundle: string | undefined;

export async function startWorker(path: string, token: string) {
  bundle ??= (await build({
    entryPoints: [config.main],
    bundle: true,
    format: 'esm',
    external: ['node:*', 'cloudflare:*'],
    write: false,
  })).outputFiles[0].text;
  const binding = config.durable_objects.bindings[0];
  const mf = new Miniflare({
    host: '127.0.0.1',
    cf: false,
    logRequests: false,
    telemetry: { enabled: false },
    resourcePersistencePath: path === ':memory:' ? undefined : path,
    unsafeInspectDurableObjects: true,
    workers: [{ config: {
      name: config.name,
      compatibilityDate: config.compatibility_date,
      compatibilityFlags: config.compatibility_flags,
      manifest: {
        mainModule: 'worker.mjs',
        modulesRoot: process.cwd(),
        modules: { 'worker.mjs': { type: 'esm', contents: bundle } },
      },
      env: {
        TEST_LOOPBACK: { type: 'text', value: '1' },
        STORAGE_TOKEN: { type: 'text', value: token },
        [binding.name]: { type: 'durable-object', worker: config.name, exportName: binding.class_name },
      },
      exports: {
        [config.migrations[0].new_sqlite_classes[0]]: { type: 'durable-object', storage: 'sqlite' },
      },
    } }],
  });
  return {
    url: (await mf.ready).origin,
    dispatch: mf.dispatchFetch.bind(mf),
    close: () => mf.dispose(),
    async effectCount() {
      const db = await mf.unsafeGetDurableObjectStorage(config.name, binding.class_name, { name: 'owner' });
      return (await db.exec('SELECT count(*) AS count FROM synthetic_effects'))[0].count;
    },
  };
}
