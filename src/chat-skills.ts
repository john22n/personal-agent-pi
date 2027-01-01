import type { Context } from '@earendil-works/chord/context';
import { LiveDoc, type EntryId, type EntryRecord, type HookApi } from '@earendil-works/pi-durable';
import { isSkillPin, type loadSkills } from './runtime-skills.ts';

export type SkillCatalog = ReturnType<typeof loadSkills>;

/** Resolve exact reviewed content, never a substitute for a durable pin. */
export function resolvePins(value: unknown, catalog?: SkillCatalog) {
  if (value === undefined) return [];
  if (!Array.isArray(value)) throw new Error('Invalid skill pins');
  const seen = new Set<string>();
  return value.map(pin => {
    if (!isSkillPin(pin) || Object.keys(pin).length !== 3 || seen.has(pin.name)) throw new Error('Invalid skill pins');
    seen.add(pin.name);
    const skill = catalog?.resolve(pin.name);
    if (!skill || skill.version !== pin.version || skill.digest !== pin.digest) throw new Error('Incompatible skill pins');
    return skill;
  });
}

/** Read the live run's initial input, not the latest queued input or mutable process state. */
export async function liveSkills(first: EntryId | undefined, read: (id: EntryId) => Promise<EntryRecord | undefined>,
  catalog?: SkillCatalog) {
  if (!first) throw new Error('Missing Chat run input');
  const entry = await read(first);
  if (entry?.kind !== 'owner.input' || !entry.data) throw new Error('Invalid Chat run input');
  return resolvePins((entry.data as { skills?: unknown }).skills, catalog);
}

export async function runSkills(api: Pick<HookApi, 'snapshot' | 'conversationId'> & {
  entry(id: EntryId, ctx: Context): Promise<EntryRecord | undefined>;
}, ctx: Context, catalog?: SkillCatalog) {
  const live = await api.snapshot(LiveDoc, api.conversationId, ctx);
  return liveSkills(live?.run?.first, id => api.entry(id, ctx), catalog);
}
