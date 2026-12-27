import type { Context } from '@earendil-works/chord/context';
import { StorageRequestError, type Storage, type Seq } from '@earendil-works/pi-durable';
import { HttpError } from './http.ts';

export async function connect(url: string, token: string): Promise<Storage> {
  const endpoint = URL.parse(url);
  const local = endpoint?.protocol === 'http:' && ['127.0.0.1', '[::1]', 'localhost'].includes(endpoint.hostname);
  if (!endpoint || endpoint.href !== `${endpoint.origin}/` || (!local && endpoint.protocol !== 'https:')) {
    throw new Error('Expected an HTTPS storage origin or local loopback HTTP origin');
  }
  const rpc = `${endpoint.origin}/v1/storage`;
  let closed = false;
  let fence: string | undefined;
  async function call<T>(
    method: keyof Storage | 'claim',
    args: unknown[],
    signal?: AbortSignal,
  ): Promise<T> {
    if (closed) throw new Error('Storage closed');
    const batchId = method === 'commit' ? crypto.randomUUID() : undefined;
    const body = JSON.stringify({ method, args, fence, batchId });
    async function send() {
      const timeout = AbortSignal.timeout(5000);
      const response = await fetch(rpc, {
        method: 'POST',
        redirect: 'error',
        headers: { authorization: `Bearer ${token}` },
        body,
        signal: signal ? AbortSignal.any([timeout, signal]) : timeout,
      });
      if (response.status === 413 && method !== 'commit' && method !== 'mintId' && method !== 'claim') {
        throw new StorageRequestError('Read exceeds storage limits');
      }
      if (!response.ok) throw new HttpError(response.status);
      return response.json();
    }
    const reply = await send().catch((error) => {
      if (!batchId || (error instanceof HttpError && error.status < 500)) throw error;
      return send();
    });
    if (reply.failure) throw new Error(reply.failure);
    if (reply.invalid !== undefined) throw new StorageRequestError(reply.invalid);
    if (batchId && reply.value?.batchId !== batchId) throw new Error('Invalid receipt ID');
    return reply.value;
  }
  function read<K extends Exclude<keyof Storage, 'publishing'>>(method: K) {
    return (...args: unknown[]) => {
      const context = args.pop() as Context;
      return call<Awaited<ReturnType<Storage[K]>>>(method, args, context.abortSignal);
    };
  }
  fence = await call<string>('claim', []);
  return {
    async commit(batches, receive) {
      const result = await call<{ seqs: Seq[]; stored: number; kind: string; refused: string }>(
        'commit',
        [batches],
      );
      if (
        !Array.isArray(result.seqs) ||
        result.seqs.length !== result.stored ||
        !result.seqs.every((seq, i) => Number.isSafeInteger(seq) && (!i || seq > result.seqs[i - 1])) ||
        !(
          (result.kind === 'stored' && result.stored === batches.length) ||
          (result.kind === 'refused' &&
            result.stored < batches.length &&
            typeof result.refused === 'string')
        )
      ) {
        throw new Error('Invalid receipt');
      }
      result.seqs.forEach((seq, index) => receive(index, seq));
      return result.kind === 'stored'
        ? { kind: 'stored', stored: result.stored }
        : { kind: 'refused', stored: result.stored, refused: new Error(result.refused) };
    },
    mintId: () => call('mintId', []),
    conversation: read('conversation'),
    scanConversations: read('scanConversations'),
    entry: read('entry'),
    scanEntries: read('scanEntries'),
    findLatestHeadMarker: read('findLatestHeadMarker'),
    task: read('task'),
    scanTasks: read('scanTasks'),
    submission: read('submission'),
    scanSubmissions: read('scanSubmissions'),
    submissionByRequest: read('submissionByRequest'),
    document: read('document'),
    scanDocuments: read('scanDocuments'),
    findDocument: read('findDocument'),
    async close() {
      closed = true;
    },
  };
}
