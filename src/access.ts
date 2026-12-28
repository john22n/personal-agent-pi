import type { IncomingMessage } from 'node:http';
import { createRemoteJWKSet, jwtVerify } from 'jose';
import { bearerVerifier, HttpError } from './http.ts';

export type RunnerAuthSettings =
  | { mode: 'bearer'; apiToken: string; browser?: never }
  | { mode: 'browser'; apiToken?: never; browser: { issuer: string; audience: string; email: string; origin: string } };

export function authFromEnv(env: NodeJS.ProcessEnv): RunnerAuthSettings {
  const {
    API_TOKEN: apiToken, BROWSER_ISSUER: issuer, BROWSER_AUDIENCE: audience,
    BROWSER_OWNER_EMAIL: email, BROWSER_ORIGIN: origin,
  } = env;
  if (apiToken !== undefined && [issuer, audience, email, origin].every((value) => value === undefined)) {
    return { mode: 'bearer', apiToken };
  }
  if (apiToken !== undefined || !issuer || !audience || !email || !origin) {
    throw new Error('Invalid runner authentication settings');
  }
  return { mode: 'browser', browser: { issuer, audience, email, origin } };
}

export function createRunnerVerifier(settings: RunnerAuthSettings, storageToken: string) {
  const invalid = new Error('Invalid runner authentication settings');
  if (!storageToken?.trim()) throw invalid;
  if (settings.mode === 'bearer') {
    if (settings.browser !== undefined || settings.apiToken === storageToken) throw invalid;
    return bearerVerifier(settings.apiToken);
  }
  if (settings.mode !== 'browser' || settings.apiToken !== undefined || !settings.browser) throw invalid;
  const { issuer, audience, email, origin } = settings.browser;
  const site = URL.parse(origin);
  if (!site || site.protocol !== 'https:' || site.origin !== origin ||
      !issuer || !/^https:\/\/[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.cloudflareaccess\.com$/.test(issuer) ||
      !audience || !/^[!-~]+$/.test(audience) || !email || !/^[^\s@]+@[^\s@]+$/.test(email)) throw invalid;
  const keys = createRemoteJWKSet(new URL(`${issuer}/cdn-cgi/access/certs`));
  return async (req: IncomingMessage) => {
    const read = req.method === 'GET' || req.method === 'HEAD';
    if (req.headersDistinct.host?.length !== 1 || req.headers.host !== site.host ||
        ((!read || req.headers.origin !== undefined) && req.headers.origin !== origin)) {
      throw new HttpError(403);
    }
    const assertion = req.headers['cf-access-jwt-assertion'];
    if (typeof assertion !== 'string') return false;
    try {
      const { payload } = await jwtVerify(assertion, keys, {
        algorithms: ['RS256'], issuer, audience, requiredClaims: ['exp', 'nbf'],
      });
      return payload.type === 'app' && payload.email === email;
    } catch {
      return false;
    }
  };
}
