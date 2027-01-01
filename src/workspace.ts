import { BACKGROUND_CONTEXT as context } from '@earendil-works/chord/context';
import { defineDoc, type Harness } from '@earendil-works/pi-durable';
import { createHash } from 'node:crypto';
import { HttpError, uuidV4 } from './http.ts';
import { countOpenTasks } from './workspace-counts.ts';

type Item = { id: string; revision: number; title: string };
export type Task = Item & {
  projectId: string | null;
  due: string;
  status: 'open' | 'completed' | 'cancelled';
  completedAt?: string | null;
};
export type Project = Item & {
  description: string;
  reference: string;
  status: 'active' | 'paused' | 'completed';
  archived: boolean;
};
export type Workspace = { tasks: Task[]; projects: Project[] };

export const workspace = defineDoc<Workspace>({
  kind: 'owner.workspace', version: 1, scope: 'session',
  initial: () => ({ tasks: [], projects: [] }),
  checkpointWhen: (_, __, info) => info.deltasSinceBase >= 31,
});

type Receipt = { commandId: string; digest: string; saved: Task | Project };
const receipts = defineDoc<{ next: number; entries: Receipt[] }>({
  kind: 'owner.workspace.receipts', version: 1, scope: 'session',
  initial: () => ({ next: 0, entries: [] }),
  checkpointWhen: (_, __, info) => info.deltasSinceBase >= 31,
});

type Change = { commandId: string } & (
  { kind: 'task'; record: Task } | { kind: 'project'; record: Project; confirmOpen?: number }
);

function isObjectWithOnlyKeys(value: unknown, allowed: string[]): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value) &&
    Object.keys(value).every(key => allowed.includes(key));
}

export const titleLimit = 100;
export function validTitle(title: unknown): title is string {
  return typeof title === 'string' && !!title.trim() && title.length <= titleLimit;
}

function validChange(input: unknown): input is Change {
  if (!isObjectWithOnlyKeys(input, ['kind', 'record', 'confirmOpen', 'commandId'])) return false;
  if (typeof input.commandId !== 'string' || !uuidV4.test(input.commandId)) return false;
  const { kind, record, confirmOpen } = input;
  const common = ['id', 'revision', 'title', 'status'];
  const extra = kind === 'task' ? ['projectId', 'due', 'completedAt'] : ['description', 'reference', 'archived'];
  if (!isObjectWithOnlyKeys(record, [...common, ...extra])) return false;
  const { id, revision, title, status } = record;
  if (typeof id !== 'string' || !uuidV4.test(id) ||
      typeof revision !== 'number' || !Number.isSafeInteger(revision) || revision < 0 ||
      !validTitle(title)) return false;
  if (kind === 'task') {
    const { projectId, due, completedAt } = record;
    return confirmOpen === undefined && (status === 'open' || status === 'completed' || status === 'cancelled') &&
      (completedAt == null || typeof completedAt === 'string') && (projectId === null || typeof projectId === 'string') &&
      (due === '' || (typeof due === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(due) &&
        new Date(due).toJSON() === due + 'T00:00:00.000Z'));
  }
  const { description, reference, archived } = record;
  return kind === 'project' && (status === 'active' || status === 'paused' || status === 'completed') &&
    (confirmOpen === undefined || (typeof confirmOpen === 'number' && Number.isSafeInteger(confirmOpen) && confirmOpen >= 0)) &&
    typeof archived === 'boolean' && typeof description === 'string' && description.length <= 1000 &&
    typeof reference === 'string' && reference.length <= 500 &&
    (!reference || (/^https?:\/\//i.test(reference) && URL.canParse(reference)));
}

export function saveWorkspace(harness: Harness, input: unknown) {
  if (!validChange(input)) throw new HttpError(400);
  const { kind, record, commandId } = input;
  const digest = createHash('sha256').update(JSON.stringify(input, [
    'kind', 'record', 'confirmOpen', ...Object.keys(record).sort(),
  ])).digest('hex');
  return harness.commit(async tx => {
    const recent = await tx.doc(receipts);
    const prior = recent.entries.find(entry => entry.commandId === commandId);
    if (prior) {
      if (prior.digest !== digest) throw new HttpError(400);
      // Pi revokes the document draft when the commit callback returns.
      return { ...prior.saved };
    }
    const doc = await tx.doc(workspace);
    const { tasks, projects } = doc;
    const records = kind === 'task' ? tasks : projects;
    const index = records.findIndex(item => item.id === record.id);
    const current = records[index];
    if (current && current.revision !== record.revision) return Response.json({ current }, { status: 409 });
    if (!current && record.revision !== 0) throw new HttpError(400);
    const position = current ? index : records.length;
    const revision = record.revision + 1;
    let saved: Task | Project;
    if (kind === 'task') {
      if (record.projectId !== null && !projects.some(project => project.id === record.projectId)) throw new HttpError(400);
      const completedAt = record.status === 'completed' ? tasks[index]?.completedAt ?? new Date().toISOString() : null;
      saved = { ...record, revision, completedAt };
      tasks[position] = saved;
    } else {
      if ((record.archived && !projects[index]?.archived) ||
          (record.status === 'completed' && current?.status !== 'completed')) {
        const open = countOpenTasks(tasks, record.id);
        if (open && open !== input.confirmOpen) return Response.json({ open }, { status: 409 });
      }
      saved = { ...record, revision };
      projects[position] = saved;
    }
    // Leave room for the commit envelope when Pi checkpoints the entire document.
    if (Buffer.byteLength(JSON.stringify(doc)) > 512 * 1024) throw new HttpError(400);
    // Bound receipt storage independently of workspace capacity. Older retries still hit the revision check.
    recent.entries[recent.next] = { commandId, digest, saved };
    recent.next = (recent.next + 1) % 16;
    return saved;
  }, context);
}
