import { build } from 'esbuild';
import { Miniflare } from 'miniflare';
import config from '../wrangler.json' with { type: 'json' };

const bundles = new Map<string, string>();

export async function startWorker(
  path: string,
  ownerToken: string,
  { entry = config.main, benchmarkSecret }: { entry?: string; benchmarkSecret?: string } = {},
) {
  const bundle = bundles.get(entry) ?? (await build({
    entryPoints: [entry],
    bundle: true,
    format: 'esm',
    external: ['node:*', 'cloudflare:*'],
    write: false,
  })).outputFiles[0].text;
  bundles.set(entry, bundle);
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
        STORAGE_TOKEN: { type: 'text', value: ownerToken },
        ...(benchmarkSecret === undefined ? {} : { BENCHMARK_STORAGE_TOKEN: { type: 'text' as const, value: benchmarkSecret } }),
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
    evictOwner: () => mf.unsafeEvictDurableObject(config.name, binding.class_name, { name: 'owner' }),
    async snapshot() {
      const store = await mf.getDurableObjectNamespace(binding.name);
      const response = await store.getByName('owner').fetch('http://localhost/metrics');
      if (!response.ok) throw new Error('Local SQLite metrics unavailable');
      const data = await response.json();
      if (!data || typeof data !== 'object') throw new Error('Invalid SQLite snapshot');
      const counter = (key: string) => {
        const value = Reflect.get(data, key);
        if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) {
          throw new Error(`Invalid SQLite counter: ${key}`);
        }
        return value;
      };
      return { reads: counter('reads'), writes: counter('writes'), bytes: counter('bytes'), requests: counter('requests') };
    },
    async effectCount(name: 'owner' | 'benchmark' = 'owner') {
      const db = await mf.unsafeGetDurableObjectStorage(config.name, binding.class_name, { name });
      return (await db.exec('SELECT count(*) AS count FROM synthetic_effects'))[0].count;
    },
  };
}
