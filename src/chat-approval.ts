import { BACKGROUND_CONTEXT as context } from '@earendil-works/chord/context';
import {
  defineDoc, defineExtension, defineSignal, defineTool, GenerationTask, hook,
  type ConversationId, type Harness,
  type LiveState, type Storage, type ToolExecutionResult,
} from '@earendil-works/pi-durable';
import { bool, obj, str } from '@earendil-works/pi-schema';
import { saveWorkspace, titleLimit, validTitle } from './workspace.ts';
import { uuidV4 } from './http.ts';
import { runSkills, type SkillCatalog } from './chat-skills.ts';

export const chat = defineDoc<{ conversationId?: ConversationId }>({
  kind: 'owner.chat', version: 1, scope: 'session', initial: () => ({}),
  checkpointWhen: () => true,
});

export const taskTool = 'workspace_create_task';
export const decision = defineSignal({ name: 'owner.create_task', version: 1, schema: obj({ allow: bool() }) });

function taskResult(outcome: 'unavailable' | 'denied' | 'conflict' | 'created'): ToolExecutionResult {
  return { isError: outcome !== 'created', details: outcome, output: [{ type: 'text', text: `Task ${outcome}` }] };
}

export function workspaceExtension(session: () => Harness, enabled: boolean, catalog?: SkillCatalog) {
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
        if (!enabled || api.caller !== 'model' || !validTitle(title) ||
            (await api.snapshot(chat, ctx))?.conversationId !== api.conversationId) {
          return taskResult('unavailable');
        }
        try {
          const skills = await runSkills({
            conversationId: api.conversationId, snapshot: api.snapshot,
            entry: (id, ctx) => api.commit(tx => tx.entry(id), ctx),
          }, ctx, catalog);
          if (skills.length && !skills.some(skill => skill.name === 'managing-work')) return taskResult('unavailable');
        } catch { return taskResult('unavailable'); }
        // Park inside the tool: recovery and every wake recheck the same exact preview before writing.
        const { id, until } = await api.memo('approval', { id: crypto.randomUUID(), until: api.now() + 86400000 }, ctx);
        const key = JSON.stringify({ id, title });
        const answer = await api.readSignal(decision, key, ctx);
        if (api.now() >= until) return taskResult('denied');
        if (!answer) return { kind: 'sleep', until, signals: [decision.key(key)] };
        if (answer.kind !== 'value' || !answer.value.allow) return taskResult('denied');
        const result = await saveWorkspace(session(), {
          commandId: id, kind: 'task', record: { id, title, revision: 0, projectId: null, due: '', status: 'open' },
        });
        return taskResult(result instanceof Response ? 'conflict' : 'created');
      },
    })],
  });
}

export async function pendingDecision(storage: Storage, live?: LiveState) {
  const taskId = live?.tools?.find(slot => slot.name === taskTool && slot.status === 'sleeping')?.taskId;
  if (!taskId) return;
  const task = await storage.task(taskId, context);
  if (task?.state.status !== 'sleeping' || task.abortRequested) return;
  const key = task.state.signals?.find(signal => signal.signal === decision.name)?.key;
  if (!key || !task.state.until || task.state.until <= Date.now()) return;
  let preview: unknown;
  try { preview = JSON.parse(key); } catch { return; }
  if (!preview || typeof preview !== 'object' || !('id' in preview) || !('title' in preview)) return;
  const { id, title } = preview;
  if (typeof id !== 'string' || !uuidV4.test(id) || !validTitle(title) || JSON.stringify({ id, title }) !== key) return;
  return { taskId: task.id, key, preview: { id, title } };
}
