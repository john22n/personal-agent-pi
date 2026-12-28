import { setTimeout as delay } from 'node:timers/promises';

export async function verifyRecovery(
  runner: string, apiToken: string, requestId: string, id: number,
  snapshot: () => Promise<unknown>, pause: () => Promise<void>,
) {
  if (!/^[A-Za-z0-9_-]{1,64}$/.test(requestId) || !Number.isSafeInteger(id) || id < 1) {
    throw new Error('Expected the original request ID and positive submission number');
  }
  async function check(retry = false) {
    const response = await fetch(`${runner}/requests${retry ? '' : '/' + requestId}`, {
      method: retry ? 'POST' : 'GET', redirect: 'error', signal: AbortSignal.timeout(30000),
      headers: { authorization: `Bearer ${apiToken}`, 'content-type': 'application/json' },
      body: retry ? JSON.stringify({ requestId }) : undefined,
    });
    if (response.status !== 200) throw new Error(`Runner HTTP ${response.status}`);
    const record = await response.json();
    if (record.id !== id || record.requestId !== requestId || record.status !== 'done') {
      throw new Error('Original completed submission not found');
    }
  }
  async function instance() {
    const data = await snapshot();
    if (!data || typeof data !== 'object' || !('instance' in data) || typeof data.instance !== 'string' ||
        !/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(data.instance) ||
        !('effects' in data) || data.effects !== 1 || !('submission' in data) || data.submission !== id) {
      throw new Error('Expected an instance marker and exactly one effect for the original submission');
    }
    return data.instance;
  }
  await check();
  const before = await instance();
  await pause();
  if (await instance() === before) throw new Error('Inconclusive: same instance, no retry sent');
  await check();
  await check(true);
  await check();
  await instance();
}

if (import.meta.main) {
  const [origin, requestId, id] = process.argv.slice(2);
  const { STORAGE_URL, STORAGE_TOKEN, API_TOKEN, CF_ACCESS_CLIENT_ID, CF_ACCESS_CLIENT_SECRET } = process.env;
  if (!origin || !/^https:\/\/[a-z0-9-]+-test\.[a-z0-9-]+\.workers\.dev$/.test(origin) || origin !== STORAGE_URL ||
      !STORAGE_TOKEN || !API_TOKEN || !CF_ACCESS_CLIENT_ID || !CF_ACCESS_CLIENT_SECRET ||
      process.env.BENCHMARK_STORAGE_TOKEN !== undefined || !requestId) throw new Error('Expected isolated testing runner');
  await verifyRecovery('http://127.0.0.1:3000', API_TOKEN, requestId, Number(id), async () => {
    const response = await fetch(`${origin}/v1/recovery`, {
      redirect: 'error', signal: AbortSignal.timeout(15000),
      headers: {
        authorization: `Bearer ${STORAGE_TOKEN}`,
        'CF-Access-Client-Id': CF_ACCESS_CLIENT_ID, 'CF-Access-Client-Secret': CF_ACCESS_CLIENT_SECRET,
      },
    });
    if (response.status !== 200) throw new Error(`Diagnostic HTTP ${response.status}`);
    return response.json();
  }, async () => {
    console.log('Original submission and one effect verified. Waiting 150 seconds for idle eviction.');
    await delay(150000);
  });
  console.log('PASS: new instance, recovered before retry, matching retry and final read, one effect.');
}
