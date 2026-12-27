import type { Context } from '@earendil-works/chord/context';
import { StorageRequestError, type Id, type Storage, type Seq } from '@earendil-works/pi-durable';
import { HttpError } from './http.ts';

export interface RunnerOwnership {
  fence?: string;
  pendingRenewalFence?: string;
}

function validCredential(value: string | undefined): value is string {
  return typeof value === 'string' && /^[!-~]+$/.test(value);
}

export async function connect(url: string, token: string, runner?: RunnerOwnership): Promise<Storage> {
  const endpoint = URL.parse(url);
  const local = endpoint && ['127.0.0.1', '[::1]', 'localhost'].includes(endpoint.hostname);
  if (
    !endpoint || endpoint.href !== `${endpoint.origin}/` ||
    (endpoint.protocol !== 'https:' && !(local && endpoint.protocol === 'http:'))
  ) {
    throw new Error('Expected an HTTPS storage origin or local loopback HTTP origin');
  }
  const rpc = `${endpoint.origin}/v1/storage`;
  if (!validCredential(token)) throw new Error('Invalid storage token');
  const headers = new Headers({ authorization: `Bearer ${token}` });
  if (!local) {
    const { CF_ACCESS_CLIENT_ID: id, CF_ACCESS_CLIENT_SECRET: secret } = process.env;
    if (!validCredential(id) || !validCredential(secret)) {
      throw new Error('Remote storage requires CF_ACCESS_CLIENT_ID and CF_ACCESS_CLIENT_SECRET');
    }
    headers.set('CF-Access-Client-Id', id);
    headers.set('CF-Access-Client-Secret', secret);
  }
  let closed = false;
  let fence = runner?.fence;
  async function call<T>(
    method: keyof Storage | 'claim' | 'renew' | 'reserveIds',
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
        headers,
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
  if (runner && fence) {
    runner.pendingRenewalFence ??= crypto.randomUUID();
    if (await call('renew', [runner.pendingRenewalFence]) !== runner.pendingRenewalFence) throw new Error('Invalid renewal');
    fence = runner.pendingRenewalFence;
    runner.pendingRenewalFence = undefined;
  } else {
    fence = await call<string>('claim', []);
    if (!fence || typeof fence !== 'string') throw new Error('Missing ownership fence');
  }
  if (runner) runner.fence = fence;

  // Reservations belong to this Session. Never reuse the remainder after a rotation.
  let next = 1, last = 0;
  let reservation: Promise<void> | undefined;
  // Pi serializes commits, but it may mint while a receipt is still in flight.
  let writing: Promise<unknown> | undefined;
  return {
    async commit(batches, receive) {
      const receipt = call<{ seqs: Seq[]; stored: number; kind: string; refused: string }>(
        'commit',
        [batches],
      );
      if (runner) writing = receipt;
      const result = await receipt;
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
        closed = true;
        writing = undefined;
        throw new Error('Invalid receipt');
      }
      // An explicit record ID can advance the floor past unused reserved IDs.
      if (runner) {
        for (const batch of batches.slice(0, result.stored)) {
          for (const write of batch) {
            const id = 'value' in write ? write.value.id : 'record' in write ? write.record.id : write.id;
            next = Math.max(next, id + 1);
          }
        }
        writing = undefined;
      }
      result.seqs.forEach((seq, index) => receive(index, seq));
      return result.kind === 'stored'
        ? { kind: 'stored', stored: result.stored }
        : { kind: 'refused', stored: result.stored, refused: new Error(result.refused) };
    },
    async mintId<I extends Id<string>>() {
      if (!runner) return call<I>('mintId', []);
      while (writing || next > last) {
        if (closed) throw new Error('Storage closed');
        if (writing) {
          await writing;
          continue;
        }
        reservation ??= call<[number, number]>('reserveIds', []).then(([start, end]) => {
          if (!Number.isSafeInteger(start) || start <= last || !Number.isSafeInteger(end) || end < start) {
            throw new Error('Invalid ID reservation');
          }
          next = Math.max(next, start);
          last = end;
          reservation = undefined;
        });
        await reservation;
      }
      if (closed) throw new Error('Storage closed');
      return next++ as I;
    },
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
