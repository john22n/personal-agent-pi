import { BACKGROUND_CONTEXT as context, type Context } from '@earendil-works/chord/context';
import {
  defineDoc, defineExtension, defineSignal, defineTool, GenerationTask, hook,
  type ConversationId, type Harness,
  type LiveState, type Storage, type ToolExecutionApi, type ToolExecutionResult,
} from '@earendil-works/pi-durable';
import { bool, compile, int, lit, obj, opt, str } from '@earendil-works/pi-schema';
import { readSchedules, saveSchedule } from './schedules.ts';
import { resolveTime } from './schedule-time.ts';
import { proposalFields, ruleFields, validScheduleRule } from './schedule-rule.ts';
import type { Rule } from './schedule-types.ts';
import { saveWorkspace, titleLimit, validTitle } from './workspace.ts';
import { uuidV4 } from './http.ts';
import { runSkills, type SkillCatalog } from './chat-skills.ts';
import { draftParameters, draftTool, proposeDraft } from './drafts.ts';

export const chat = defineDoc<{ conversationId?: ConversationId }>({
  kind: 'owner.chat', version: 1, scope: 'session', initial: () => ({}),
  checkpointWhen: () => true,
});

export const taskTool = 'workspace_create_task';
export const scheduleTool = 'schedules_propose';
export const statusTool = 'schedules_status';
export type Preview = { id: string; title: string } & (
  { schedule?: never; next?: never } | { schedule: Rule; next: number }
);
const scheduleSchema = obj({ ...ruleFields, id: str(), revision: lit(0) });
const validRule = compile(scheduleSchema).check;
export const decision = defineSignal({ name: 'owner.create_task', version: 1,
  schema: obj({ allow: bool(), schedule: opt(scheduleSchema), next: opt(int()) }) });

export function approvedRule(value: unknown, id: string) {
  if (!validRule(value) || value.id !== id || !validScheduleRule(value)) return;
  return value;
}

function taskResult(outcome: 'unavailable' | 'denied' | 'conflict' | 'created'): ToolExecutionResult {
  return { isError: outcome !== 'created', details: outcome, output: [{ type: 'text', text: `Task ${outcome}` }] };
}

async function approval(api: ToolExecutionApi, ctx: Context, preview: (id: string) => Preview | undefined) {
  // Keep the memo name and exact serialized preview stable across recovery and every wake.
  const { id, until } = await api.memo('approval', { id: crypto.randomUUID(), until: api.now() + 86400000 }, ctx);
  const checked = preview(id);
  if (!checked) return { kind: 'invalid' } as const;
  const key = JSON.stringify(checked);
  const answer = await api.readSignal(decision, key, ctx);
  if (api.now() >= until) return { kind: 'denied' } as const;
  if (!answer) return { kind: 'sleep', until, signals: [decision.key(key)] } as const;
  if (answer.kind !== 'value' || !answer.value.allow) return { kind: 'denied' } as const;
  return { kind: 'approved', preview: checked, schedule: answer.value.schedule, next: answer.value.next } as const;
}

export function workspaceExtension(session: () => Harness, enabled: boolean, catalog?: SkillCatalog, owner?: string) {
  async function permitted(api: ToolExecutionApi, ctx: Context, name?: string) {
    if (!enabled || api.caller !== 'model' || (await api.snapshot(chat, ctx))?.conversationId !== api.conversationId) return false;
    try {
      const skills = await runSkills({
        conversationId: api.conversationId, snapshot: api.snapshot,
        entry: (id, ctx) => api.commit(tx => tx.entry(id), ctx),
      }, ctx, catalog);
      return !name || (name === 'managing-work' && !skills.length) || skills.some(skill => skill.name === name);
    } catch { return false; }
  }
  return defineExtension({
    name: 'owner.workspace.v1',
    hooks: [hook(GenerationTask, {
      async beforeRequest({ messages }, api, ctx) {
        let skills;
        try { skills = await runSkills(api, ctx, catalog); }
        // Pi reports hook throws and continues. Empty context makes our provider reject before dispatch instead.
        catch { return { messages: [] }; }
        if (!skills.length) return;
        // Request-only instructions: never persist sections that Pi could retain after a render throws.
        return { messages: [{ role: 'system', content: skills.map(skill =>
          `# ${skill.name}\n${skill.instructions}`).join('\n\n'), timestamp: api.now() }, ...messages] };
      },
    })],
    tools: [defineTool({
      name: taskTool, description: 'Ask the owner to create one local Workspace task.',
      parameters: obj({ title: str({ minLength: 1, maxLength: titleLimit }) }),
      replay: 'safe', callers: ['model'],
      async execute({ title }, api, ctx) {
        if (!validTitle(title) || !await permitted(api, ctx, 'managing-work')) return taskResult('unavailable');
        // Park inside the tool: recovery and every wake recheck the same exact preview before writing.
        const answer = await approval(api, ctx, id => ({ id, title }));
        if (answer.kind === 'sleep') return answer;
        if (answer.kind !== 'approved' || answer.schedule) return taskResult('denied');
        const { id } = answer.preview;
        const result = await saveWorkspace(session(), {
          commandId: id, kind: 'task', record: { id, title, revision: 0, projectId: null, due: '', status: 'open' },
        });
        return taskResult(result instanceof Response ? 'conflict' : 'created');
      },
    }), defineTool({
      name: scheduleTool, parameters: obj(proposalFields), replay: 'safe', callers: ['model'],
      description: 'With the Schedules skill, propose a new in-app reminder or daily brief for owner approval. Use YYYY-MM-DD, HH:mm and an IANA zone.',
      async execute({ title, kind, date, time, zone, daily }, api, ctx) {
        const failure = (details: string): ToolExecutionResult => ({ isError: true, details,
          output: [{ type: 'text', text: `Schedule ${details}` }] });
        if (!await permitted(api, ctx, 'managing-schedules')) return failure('unavailable');
        const answer = await approval(api, ctx, id => {
          const schedule = approvedRule({ id, revision: 0, title, kind, date, time, zone, daily }, id);
          if (schedule) return { id, title, schedule, next: resolveTime(date, time, zone) };
        });
        if (answer.kind === 'sleep') return answer;
        if (answer.kind !== 'approved') return failure(answer.kind);
        const { id } = answer.preview;
        const record = approvedRule(answer.schedule, id);
        if (!record || answer.next !== resolveTime(record.date, record.time, record.zone)) return failure('invalid');
        const saved = await saveSchedule(session(), { commandId: id, record, next: answer.next });
        if (saved instanceof Response) return failure('rejected');
        const summary = { title: saved.title, kind: saved.kind, date: saved.date, time: saved.time,
          zone: saved.zone, daily: saved.daily, next: saved.next };
        return { details: 'saved', output: [{ type: 'text', text: `Schedule saved: ${JSON.stringify(summary)}` }] };
      },
    }), defineTool({
      name: statusTool, parameters: obj({}), replay: 'safe', callers: ['model'],
      description: 'With the Status skill, read in-app reminder and brief timing, cancellations and delivery attempts. Times are Unix milliseconds.',
      async execute(_args, api, ctx) {
        if (!await permitted(api, ctx, 'reviewing-status')) {
          return { isError: true, output: [{ type: 'text', text: 'Schedule status unavailable' }] };
        }
        const { records, deliveries } = await readSchedules(session());
        const summary = {
          limited: records.length > 10 || deliveries.length > 10,
          schedules: records.slice(-10).map(({ id, title, kind, daily, zone, next, cancelled }) =>
            ({ id, title, kind, daily, zone, next, cancelled })),
          deliveries: deliveries.toSorted((a, b) => b.due - a.due).slice(0, 10).map(({
            scheduleId, title, due, status, deliveredAt, late, missed, attempts, retryAt,
          }) => ({ scheduleId, title, due, status, deliveredAt, late, missed, attempts, retryAt })),
        };
        return { output: [{ type: 'text', text: JSON.stringify(summary) }] };
      },
    }), defineTool({
      name: draftTool, parameters: draftParameters, replay: 'safe', callers: ['model'],
      description: 'Prepare a draft for owner review and manual copy. Cannot approve or send.',
      async execute(args, api, ctx) {
        if (owner && await permitted(api, ctx)) {
          const id = await api.memo('draft', crypto.randomUUID(), ctx);
          if (await proposeDraft(session(), owner, id, args)) {
            return { details: id, output: [{ type: 'text', text: 'Draft prepared for review. Not sent.' }] };
          }
        }
        return { isError: true, output: [{ type: 'text', text: 'Draft not saved. Check fields and available space.' }] };
      },
    })],
  });
}

export async function pendingDecision(storage: Storage, live?: LiveState) {
  const slot = live?.tools?.find(slot => (slot.name === taskTool || slot.name === scheduleTool) && slot.status === 'sleeping');
  if (!slot?.taskId) return;
  const task = await storage.task(slot.taskId, context);
  if (task?.state.status !== 'sleeping' || task.abortRequested) return;
  const key = task.state.signals?.find(signal => signal.signal === decision.name)?.key;
  if (!key || !task.state.until || task.state.until <= Date.now()) return;
  let preview: unknown;
  try { preview = JSON.parse(key); } catch { return; }
  if (!preview || typeof preview !== 'object' || !('id' in preview) || !('title' in preview)) return;
  const { id, title } = preview;
  if (typeof id !== 'string' || !uuidV4.test(id) || !validTitle(title)) return;
  let checked: Preview = { id, title };
  if (slot.name === scheduleTool) {
    const rule = approvedRule('schedule' in preview && preview.schedule, id);
    if (!rule || rule.title !== title) return;
    checked = { id, title, schedule: rule, next: resolveTime(rule.date, rule.time, rule.zone) };
  }
  if (JSON.stringify(checked) !== key) return;
  return { taskId: task.id, key, preview: checked };
}
