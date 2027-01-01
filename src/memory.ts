import { BACKGROUND_CONTEXT as context } from '@earendil-works/chord/context';
import { defineDoc, type Harness } from '@earendil-works/pi-durable';
import { createHash } from 'node:crypto';
import { HttpError, uuidV4 } from './http.ts';

export type Memory = { revision: number; preferences: { id: string; text: string }[] };

export const memory = defineDoc<Memory>({
  kind: 'owner.memory', version: 1, scope: 'session',
  initial: () => ({ revision: 0, preferences: [] }),
  checkpointWhen: (_, __, info) => info.deltasSinceBase >= 31,
});

const receipts = defineDoc<{ next: number; entries: { commandId: string; digest: string; revision: number }[] }>({
  kind: 'owner.memory.receipts', version: 1, scope: 'session',
  initial: () => ({ next: 0, entries: [] }),
  checkpointWhen: (_, __, info) => info.deltasSinceBase >= 31,
});

export function saveMemory(harness: Harness, input: unknown) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new HttpError(400);
  const { action, id, revision, text, commandId } = input as Record<string, unknown>;
  if (typeof commandId !== 'string' || !uuidV4.test(commandId) ||
      typeof id !== 'string' || !uuidV4.test(id) || typeof revision !== 'number' ||
      !Number.isSafeInteger(revision) || revision < 0) throw new HttpError(400);
  const trimmed = typeof text === 'string' ? text.trim() : '';
  if (action === 'forget') {
    if (Object.keys(input).length !== 4) throw new HttpError(400);
  } else if ((action !== 'add' && action !== 'edit') || Object.keys(input).length !== 5 ||
      !trimmed || trimmed.length > 500) throw new HttpError(400);
  const digest = createHash('sha256').update(JSON.stringify({
    action, id, revision, ...(action === 'forget' ? {} : { text: trimmed }),
  })).digest('hex');

  return harness.commit(async tx => {
    const recent = await tx.doc(receipts);
    const prior = recent.entries.find(entry => entry.commandId === commandId);
    if (prior && prior.digest !== digest) throw new HttpError(400);
    const doc = await tx.doc(memory);
    // A retry acknowledges the command, not a historical copy of preference text.
    if (prior) return Response.json(doc);
    if (doc.revision !== revision) return Response.json(doc, { status: 409 });
    const index = doc.preferences.findIndex(item => item.id === id);
    if (action === 'add') {
      if (index >= 0 || doc.preferences.length >= 100) throw new HttpError(400);
      doc.preferences.push({ id, text: trimmed });
    } else {
      if (index < 0) throw new HttpError(400);
      if (action === 'forget') doc.preferences.splice(index, 1);
      else doc.preferences[index].text = trimmed;
    }
    doc.revision++;
    recent.entries[recent.next] = { commandId, digest, revision: doc.revision };
    recent.next = (recent.next + 1) % 16;
    return Response.json(doc);
  }, context);
}
