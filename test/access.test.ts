import assert from 'node:assert/strict';
import { once } from 'node:events';
import { Agent, request, type OutgoingHttpHeaders } from 'node:http';
import test, { type TestContext } from 'node:test';
import { exportJWK, generateKeyPair, SignJWT, type JWTPayload } from 'jose';
import { authFromEnv } from '../src/access.ts';
import { startRunner } from '../src/runner.ts';
import { startStorage } from '../src/storage.ts';
import { stageAssets } from './assets.ts';

const browser = {
  BROWSER_ISSUER: 'https://team.cloudflareaccess.com',
  BROWSER_AUDIENCE: 'owner-app',
  BROWSER_OWNER_EMAIL: 'owner@example.invalid',
  BROWSER_ORIGIN: 'https://app.example.invalid',
};
const storageToken = crypto.randomUUID();
const keys = await generateKeyPair('RS256');
const jwk = { ...await exportJWK(keys.publicKey), kid: 'test' };
const origin = browser.BROWSER_ORIGIN;
const assertion = 'cf-access-jwt-assertion';

function sign(overrides: JWTPayload = {}, key = keys.privateKey) {
  const now = Math.floor(Date.now() / 1000);
  return new SignJWT({
    iss: browser.BROWSER_ISSUER, aud: [browser.BROWSER_AUDIENCE], email: browser.BROWSER_OWNER_EMAIL,
    type: 'app', nbf: now - 1, exp: now + 60, jti: crypto.randomUUID(), ...overrides,
  }).setProtectedHeader({ alg: 'RS256', kid: jwk.kid }).sign(key);
}

async function setup(t: TestContext) {
  const db = await startStorage(':memory:', storageToken);
  const send = globalThis.fetch;
  t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
    if (url === db.url + '/v1/storage') return send(url, init);
    assert.equal(String(url), browser.BROWSER_ISSUER + '/cdn-cgi/access/certs');
    return Response.json({ keys: [jwk] });
  });
  const app = await startRunner(db.url, storageToken, authFromEnv(browser));
  t.after(async () => { await app.close(); await db.close(); });
  return function device() {
    const agent = new Agent({ keepAlive: true, maxSockets: 1 });
    t.after(() => agent.destroy());
    return async (path: string, headers: OutgoingHttpHeaders, body?: string) => {
      const req = request(app.url + path, {
        agent, method: body ? 'POST' : 'GET', headers: { host: 'app.example.invalid', ...headers },
      });
      req.end(body);
      const [res] = await once(req, 'response');
      let text = '';
      for await (const chunk of res) text += chunk;
      return { status: res.statusCode, text, reused: req.reusedSocket };
    };
  };
}

test('only the signed owner can load the staged page and script', async (t) => {
  await stageAssets(t);
  const send = (await setup(t))();
  const owner = { [assertion]: await sign() };
  const other = { [assertion]: await sign({ email: 'other@example.invalid' }) };
  for (const [path, expected] of [
    ['/', '<script src="/assets/app.js"></script>'],
    ['/assets/app.js', '/* synthetic bundle */'],
  ]) {
    const result = await send(path, owner);
    assert.equal(result.status, 200);
    assert.equal(result.text, expected);
    assert.equal((await send(path, other)).status, 401);
    assert.equal((await send(path, {})).status, 401);
  }
});

test('two independently signed devices share one owner submission', async (t) => {
  const device = await setup(t);
  const write = await device()('/requests', { [assertion]: await sign(), origin }, '{"requestId":"shared"}');
  assert.equal(write.status, 200);
  assert.equal(JSON.parse(write.text).status, 'done');
  const read = await device()('/requests/shared', { [assertion]: await sign() });
  assert.equal(read.status, 200);
  assert.deepEqual(JSON.parse(read.text), JSON.parse(write.text));
});

test('even signed requests need the exact host and any supplied Origin; mutations always need Origin', async (t) => {
  const send = (await setup(t))();
  const headers = { [assertion]: await sign() };
  const foreign = origin + '.evil.invalid';
  for (const extra of [{ host: '127.0.0.1' }, { host: 'app.example.invalid:443' }, { origin: foreign }, { origin: 'null' }]) {
    assert.equal((await send('/requests/unknown', { ...headers, ...extra })).status, 403);
  }
  for (const extra of [{}, { origin: foreign }, { origin: 'null' }]) {
    assert.equal((await send('/requests', { ...headers, ...extra }, '{"requestId":"blocked"}')).status, 403);
  }
  assert.equal((await send('/requests/blocked', headers)).status, 404);
});

test('assets and APIs reject missing, forged, incomplete and non-owner identities', async (t) => {
  const send = (await setup(t))();
  const forged = await sign({}, (await generateKeyPair('RS256')).privateKey);
  for (const path of ['/', '/assets/app.js', '/requests/shared', '/v1/storage', '/events']) {
    const response = await send(path, {
      'cf-access-authenticated-user-email': browser.BROWSER_OWNER_EMAIL,
      authorization: `Bearer ${storageToken}`,
    });
    assert.equal(response.status, 401);
    assert.equal(response.text, '{}');
  }
  for (const token of [
    'invalid', forged, await sign({ iss: 'https://other.cloudflareaccess.com' }),
    await sign({ aud: ['other'] }), await sign({ email: 'other@example.invalid' }),
    await sign({ type: 'org' }), await sign({ exp: undefined }), await sign({ nbf: undefined }),
    await sign({ nbf: Math.floor(Date.now() / 1000) + 30 }),
  ]) {
    assert.equal((await send('/requests', { [assertion]: token, origin }, '{"requestId":"blocked"}')).status, 401);
  }
});

test('keep-alive rechecks expiry and loss of assertion after edge logout; reconnect needs fresh identity', async (t) => {
  const device = await setup(t);
  const send = device();
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  const headers = { [assertion]: await sign(), origin };
  assert.equal((await send('/requests', headers, '{"requestId":"existing"}')).status, 200);
  const path = '/requests/existing';
  const logout = await send(path, {});
  assert.equal(logout.reused, true);
  assert.equal(logout.status, 401);
  t.mock.timers.tick(60_000);
  const expired = await send(path, headers);
  assert.equal(expired.reused, true);
  assert.equal(expired.status, 401);
  const reconnect = device();
  assert.equal((await reconnect(path, headers)).status, 401);
  assert.equal((await reconnect(path, { [assertion]: await sign() })).status, 200);
});

test('invalid or mixed authentication fails before opening storage', async () => {
  await assert.rejects(startRunner('invalid', storageToken, authFromEnv({ API_TOKEN: '  ' })), /Bearer token required/);
  for (const settings of [
    {}, { API_TOKEN: storageToken }, { API_TOKEN: 'private', BROWSER_ORIGIN: '' },
    { ...browser, API_TOKEN: 'private' }, { ...browser, API_TOKEN: '' },
    ...Object.keys(browser).map((key) => ({ ...browser, [key]: undefined })),
    { ...browser, BROWSER_AUDIENCE: ' ' }, { ...browser, BROWSER_OWNER_EMAIL: '*' },
    { ...browser, BROWSER_ISSUER: 'http://team.cloudflareaccess.com' },
    { ...browser, BROWSER_ISSUER: 'https://team.cloudflareaccess.com.evil.invalid' },
    { ...browser, BROWSER_ISSUER: 'https://evil.invalid/path/team.cloudflareaccess.com' },
    { ...browser, BROWSER_ORIGIN: 'http://app.example.invalid' },
    { ...browser, BROWSER_ORIGIN: 'https://app.example.invalid/path' },
  ]) {
    await assert.rejects(async () => startRunner('invalid', storageToken, authFromEnv(settings)), /runner authentication/i);
  }
});
