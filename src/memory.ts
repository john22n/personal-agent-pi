import { BACKGROUND_CONTEXT as context } from '@earendil-works/chord/context';
import { defineDoc, type Harness } from '@earendil-works/pi-durable';
import { HttpError, uuidV4 } from './http.ts';

export type Memory = { revision: number; preferences: { id: string; text: string }[] };

export const memory = defineDoc<Memory>({
  kind: 'owner.memory', version: 1, scope: 'session',
  initial: () => ({ revision: 0, preferences: [] }),
  checkpointWhen: (_, __, info) => info.deltasSinceBase >= 31,
});

export function saveMemory(harness: Harness, input: unknown) {
  if (!input || typeof input !== 'object') throw new HttpError(400);
  const { action, id, revision, text } = input as Record<string, unknown>;
  if (typeof id !== 'string' || !uuidV4.test(id) || typeof revision !== 'number' ||
      !Number.isSafeInteger(revision) || revision < 0) throw new HttpError(400);
  const trimmed = typeof text === 'string' ? text.trim() : '';
  if (action === 'forget') {
    if (Object.keys(input).length !== 3) throw new HttpError(400);
  } else if ((action !== 'add' && action !== 'edit') || Object.keys(input).length !== 4 ||
      !trimmed || trimmed.length > 500) throw new HttpError(400);

  return harness.commit(async tx => {
    const doc = await tx.doc(memory);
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
    return Response.json(doc);
  }, context);
}
