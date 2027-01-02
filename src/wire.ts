import { timingSafeEqual } from 'node:crypto';

export class HttpError extends Error {
  readonly status: number;
  constructor(status: number) {
    super(`HTTP ${status}`);
    this.status = status;
  }
}

export function authorized(header: string | null | undefined, token: string) {
  const auth = Buffer.from(header ?? '');
  const expected = Buffer.from(`Bearer ${token}`);
  return auth.length === expected.length && timingSafeEqual(auth, expected);
}

export async function body(stream: AsyncIterable<Uint8Array>, limit: number) {
  const chunks: Uint8Array[] = [];
  let bytes = 0;
  for await (const chunk of stream) {
    bytes += chunk.byteLength;
    if (bytes > limit) throw new HttpError(413);
    chunks.push(chunk);
  }
  try {
    return JSON.parse(new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(Buffer.concat(chunks)));
  } catch {
    throw new HttpError(400);
  }
}

export function encode(result: unknown) {
  const json = JSON.stringify(result);
  if (Buffer.byteLength(json) > 4 * 1024 * 1024) throw new HttpError(413);
  return json;
}
