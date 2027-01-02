import { BACKGROUND_CONTEXT as context } from '@earendil-works/chord/context';
import { defineDoc, type Harness } from '@earendil-works/pi-durable';
import { compile, int, obj, oneOf, opt, str } from '@earendil-works/pi-schema';
import { createHash } from 'node:crypto';
import { type CommandReceipts, findReceipt, recordReceipt } from './command-receipts.ts';
import { HttpError, uuidV4 } from './http.ts';

export type Draft = {
  id: string;
  revision: number;
  title: string;
  destination: string;
  body: string;
  status: 'draft' | 'awaiting-approval' | 'approved' | 'discarded' | 'executing' | 'sent' | 'failed' | 'delivery-unknown';
};

export const draftTool = 'drafts_propose';
export const draftParameters = obj({
  title: str({ minLength: 1, maxLength: 100 }),
  destination: str({ minLength: 1, maxLength: 200 }),
  body: str({ minLength: 1, maxLength: 3000 }),
});

type Proposal = Pick<Draft, 'title' | 'destination' | 'body'>;
type Connector = 'manual' | 'test';
type DraftRecord = { owner: string; connector: Connector; draft: Draft };
const records = defineDoc<{ items: DraftRecord[] }>({
  kind: 'owner.drafts', version: 1, scope: 'session', initial: () => ({ items: [] }),
  checkpointWhen: (_, __, info) => info.deltasSinceBase >= 31,
});

function valid(value: unknown, limit: number): value is string {
  return typeof value === 'string' && value.length <= limit && value.isWellFormed() && !!value.trim();
}

export async function readDrafts(harness: Harness, owner: string, connector: Connector = 'manual') {
  const items = (await harness.snapshot(records, context))?.items ?? [];
  return { drafts: items.filter(item => item.owner === owner && item.connector === connector).map(item => item.draft).reverse() };
}

export async function proposeDraft(harness: Harness, owner: string, id: string, proposal: Proposal, connector: Connector = 'manual') {
  const { title, destination, body } = proposal;
  if (Object.keys(proposal).length !== 3 || !valid(title, 100) || !valid(destination, 200) || !valid(body, 3000)) return false;
  return harness.commit(async tx => {
    const { items } = await tx.doc(records);
    const prior = items.find(item => item.draft.id === id);
    if (prior) return prior.owner === owner && prior.connector === connector &&
      prior.draft.title === title && prior.draft.destination === destination && prior.draft.body === body;
    if (items.length >= 32) {
      const oldest = items.findIndex(item => item.draft.status === 'discarded');
      if (oldest < 0) return false;
      items.splice(oldest, 1);
    }
    items.push({ owner, connector, draft: { id, revision: 1, title, destination, body, status: 'awaiting-approval' } });
    return true;
  }, context);
}

const receipts = defineDoc<CommandReceipts<unknown>>({
  kind: 'owner.drafts.receipts', version: 1, scope: 'session',
  initial: () => ({ next: 0, entries: [] }),
  checkpointWhen: (_, __, info) => info.deltasSinceBase >= 31,
});

const command = compile(obj({ commandId: str(), draft: obj({
  id: str(), revision: int(), action: oneOf(['edit', 'review', 'approve', 'discard']),
  destination: opt(str()), body: opt(str()),
}) })).check;

function lookup(items: DraftRecord[], owner: string, connector: Connector, id: string) {
  const item = items.find(item => item.owner === owner && item.connector === connector && item.draft.id === id);
  if (!item) throw new HttpError(409);
  return item.draft;
}

export function changeDraft(harness: Harness, owner: string, input: unknown, connector: Connector = 'manual') {
  if (!command(input) || !uuidV4.test(input.commandId)) throw new HttpError(400);
  const { commandId } = input;
  const { id, revision, action, destination, body } = input.draft;
  if (!uuidV4.test(id) || !Number.isSafeInteger(revision) || revision < 1 ||
      (action === 'edit') !== (destination !== undefined || body !== undefined) ||
      (destination !== undefined && !valid(destination, 200)) ||
      (body !== undefined && !valid(body, 3000))) throw new HttpError(400);
  const digest = createHash('sha256').update(JSON.stringify({
    owner, connector, id, revision, action, destination, body,
  })).digest('hex');
  return harness.commit(async tx => {
    const { items } = await tx.doc(records);
    const draft = lookup(items, owner, connector, id);
    const recent = await tx.doc(receipts);
    // Acknowledge the command with current state, never a superseded approval.
    if (findReceipt(recent, commandId, digest)) return { ...draft };
    if (draft.revision !== revision || !['draft', 'awaiting-approval', 'approved'].includes(draft.status)) {
      throw new HttpError(409);
    }
    if (action === 'edit') {
      draft.destination = destination ?? draft.destination;
      draft.body = body ?? draft.body;
      draft.status = 'draft';
    } else if (action === 'discard') draft.status = 'discarded';
    else if (action === 'review' && draft.status === 'draft') draft.status = 'awaiting-approval';
    else if (action === 'approve' && draft.status === 'awaiting-approval') draft.status = 'approved';
    else throw new HttpError(409);
    draft.revision++;
    recordReceipt(recent, { commandId, digest });
    return { ...draft };
  }, context);
}

// Only the controlled test harness supplies a sink. The runner never selects this connector.
export async function dispatchTestDraft(harness: Harness, owner: string, expected: Draft,
  sink: (approved: Draft) => Promise<'sent' | 'failed'>) {
  const approved = await harness.commit(async tx => {
    const draft = lookup((await tx.doc(records)).items, owner, 'test', expected.id);
    if (draft.status !== 'approved' || expected.status !== 'approved' || draft.revision !== expected.revision ||
        draft.title !== expected.title || draft.destination !== expected.destination || draft.body !== expected.body) {
      throw new HttpError(409);
    }
    const snapshot = Object.freeze({ ...draft });
    draft.status = 'executing';
    return snapshot;
  }, context);

  // The durable claim consumes authorization before the effect, never in the commit callback.
  let result: 'sent' | 'failed' | 'delivery-unknown';
  try { result = await sink(approved); }
  catch { result = 'delivery-unknown'; }
  return harness.commit(async tx => {
    const draft = lookup((await tx.doc(records)).items, owner, 'test', approved.id);
    if (draft.status !== 'executing' || draft.revision !== approved.revision) throw new HttpError(409);
    draft.status = result;
    return { ...draft };
  }, context);
}

// Run on test harness open, before accepting work. A claim without a receipt is not a retry ticket.
export function recoverTestDrafts(harness: Harness) {
  return harness.commit(async tx => {
    for (const { connector, draft } of (await tx.doc(records)).items) {
      if (connector === 'test' && draft.status === 'executing') draft.status = 'delivery-unknown';
    }
  }, context);
}
