import type { Context } from '@earendil-works/chord/context';
import { LiveDoc, type EntryId, type EntryRecord, type HookApi } from '@earendil-works/pi-durable';
import type { loadSkills } from './runtime-skills.ts';

export type SkillCatalog = ReturnType<typeof loadSkills>;
export type SkillPin = { name: string; version: string; digest: string };

/** Resolve exact reviewed content, never a substitute for a durable pin. */
export function resolvePins(value: unknown, catalog?: SkillCatalog) {
  if (value === undefined) return [];
  if (!Array.isArray(value)) throw new Error('Invalid skill pins');
  const seen = new Set<string>();
  return value.map(pin => {
    if (!pin || typeof pin !== 'object' || Object.keys(pin).length !== 3 ||
        typeof pin.name !== 'string' || seen.has(pin.name)) throw new Error('Invalid skill pins');
    seen.add(pin.name);
    const skill = catalog?.resolve(pin.name);
    if (!skill || skill.version !== pin.version || skill.digest !== pin.digest) throw new Error('Incompatible skill pins');
    return skill;
  });
}

/** Read the live run's initial input, not the latest queued input or mutable process state. */
export async function runSkills(api: Pick<HookApi, 'snapshot' | 'conversationId'> & {
  entry(id: EntryId, ctx: Context): Promise<EntryRecord | undefined>;
}, ctx: Context, catalog?: SkillCatalog) {
  const live = await api.snapshot(LiveDoc, api.conversationId, ctx);
  if (!live?.run?.first) throw new Error('Missing Chat run input');
  const entry = await api.entry(live.run.first, ctx);
  if (entry?.kind !== 'owner.input') throw new Error('Invalid Chat run input');
  return resolvePins((entry.data as { skills?: unknown })?.skills, catalog);
}
