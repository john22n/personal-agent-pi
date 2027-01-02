import { BACKGROUND_CONTEXT as context } from '@earendil-works/chord/context';
import {
  AgentDoc, InboxDoc, LiveDoc, type ConversationView, type EntryRecord, type Harness, type InboxState,
  type LiveState, type Storage,
} from '@earendil-works/pi-durable';
import {
  approvedRule, chat, decision, pendingDecision, scheduleTool, statusTool, taskTool, type Preview, type workspaceExtension,
} from './chat-approval.ts';
import { chatErrors, chatModel, completeReceipt, inputTokens, maxTurns } from './chat-provider.ts';
import { messageLimit } from './chat-limits.ts';
import { resolveTime } from './schedule-time.ts';
import { HttpError, uuidV4 } from './http.ts';
import { liveSkills, resolvePins, type SkillCatalog } from './chat-skills.ts';
import { isSkillPin, type SkillPin } from './runtime-skills.ts';
import { draftTool } from './drafts.ts';

export type ChatRun = {
  requestId: string;
  text: string;
  skills?: SkillPin[];
  status: 'accepted' | 'queued' | 'running' | 'completed' | 'failed' | 'waiting';
  answer?: string;
  error?: string;
  decision?: Preview;
  draftIds?: string[];
  steps: ('Accepted' | 'Queued' | 'Running' | 'Task proposed' | 'Waiting for approval' | 'Task denied' |
    'Task created' | 'Schedule proposed' | 'Schedule denied' | 'Schedule saved' | 'Status checked' |
    'Draft prepared' | 'Tool failed' | 'Completed' | 'Failed')[];
  usage?: { input: number; output: number; cost: number | null; partial: boolean };
  createdAt: number;
};

const historyLimit = 20;
const knownErrors = new Set<string>(Object.values(chatErrors));
type Admission = { requestId: string; createdAt: number; queued: boolean; skills?: SkillPin[] };

function displayPins(value: unknown) {
  if (!Array.isArray(value)) return {};
  const skills: SkillPin[] = [];
  for (const pin of value) {
    if (!isSkillPin(pin) || skills.some(skill => skill.name === pin.name)) continue;
    const { name, version, digest } = pin;
    skills.push({ name, version, digest });
  }
  return skills.length ? { skills } : {};
}

function activity(run: ChatRun, entry: EntryRecord) {
  for (const message of entry.model ?? []) {
    if (message.role === 'toolResult') {
      const schedule = message.toolName === scheduleTool;
      if (message.details === 'denied') run.steps.push(schedule ? 'Schedule denied' : 'Task denied');
      else if (message.isError) run.steps.push('Tool failed');
      else if (message.toolName === draftTool) {
        if (typeof message.details === 'string' && uuidV4.test(message.details)) {
          (run.draftIds ??= []).push(message.details);
          run.steps.push('Draft prepared');
        }
      }
      else if (message.toolName === statusTool) run.steps.push('Status checked');
      else run.steps.push(schedule ? 'Schedule saved' : 'Task created');
    }
    if (message.role !== 'assistant') continue;
    if (message.content.some(c => c.type === 'toolCall' && c.name === taskTool)) run.steps.push('Task proposed');
    if (message.content.some(c => c.type === 'toolCall' && c.name === scheduleTool)) run.steps.push('Schedule proposed');
    const { output, cost } = message.usage;
    const usage = run.usage ??= { input: 0, output: 0, cost: 0, partial: false };
    usage.partial ||= !completeReceipt(message.usage);
    usage.input += inputTokens(message.usage);
    usage.output += output;
    usage.cost = !usage.partial && usage.cost !== null && cost.total > 0 ? usage.cost + cost.total : null;
    if (run.status === 'completed' && (message.stopReason === 'stop' || message.stopReason === 'length')) {
      const answer = message.content.filter(c => c.type === 'text').map(c => c.text).join('\n');
      if (answer.trim()) run.answer = answer;
      if (message.stopReason === 'length' || !run.answer) {
        run.status = 'failed';
        run.error = message.stopReason === 'length' ? 'Chat reached the output limit.' : 'Chat returned an empty answer.';
      }
    }
  }
}

async function history(storage: Storage, { conversation, entries, docs }: ConversationView) {
  const inbox = docs[InboxDoc.definition.kind] as InboxState | undefined;
  const live = docs[LiveDoc.definition.kind] as LiveState | undefined;
  const runs: ChatRun[] = [];
  for (const entry of entries) {
    const text = entry.model?.[0]?.content;
    if (entry.kind === 'owner.input' && typeof text === 'string') {
      const { requestId, createdAt, queued, skills } = entry.data as Admission;
      const status = live?.run?.first !== entry.id ? 'completed' : live.generation || live.tools ? 'running' : 'accepted';
      const steps: ChatRun['steps'] = queued ? ['Accepted', 'Queued'] : ['Accepted'];
      if (status !== 'accepted') steps.push('Running');
      runs.push({ requestId, text, createdAt, status, steps, ...displayPins(skills) });
    } else if (runs.length) {
      activity(runs[runs.length - 1], entry);
    }
  }
  for (const item of inbox?.items ?? []) {
    if (item.mode === 'write' || typeof item.content !== 'string') continue;
    const { requestId, createdAt, skills } = item.entry?.data as Admission;
    runs.push({ requestId, text: item.content, createdAt, status: 'queued', steps: ['Accepted', 'Queued'],
      ...displayPins(skills) });
  }
  const recent = runs.slice(-historyLimit);
  // Only settled failures need metadata outside the view. Never infer placement from a later scan.
  const unanswered = recent.filter(run => run.status === 'completed' && !run.answer);
  if (unanswered.length) {
    const { items } = await storage.scanSubmissions({ conversationId: conversation.id, order: 'descending' }, historyLimit, undefined, context);
    for (const run of unanswered) {
      const submission = items.find(item => item.requestId === run.requestId);
      run.status = 'failed';
      run.error = 'Chat could not finish this request.';
      if (submission?.status === 'unanswered') {
        if (submission.reason === 'turn_limit') run.error = chatErrors.rounds;
        else if (typeof submission.detail === 'string' && knownErrors.has(submission.detail)) run.error = submission.detail;
      }
      // A turn limit stops before dispatch; a failed provider call can leave no receipt.
      if (run.usage && run.error !== chatErrors.rounds && run.error !== chatErrors.budget && run.error !== chatErrors.input) {
        run.usage.partial = true;
        run.usage.cost = null;
      }
    }
  }
  for (const run of recent) {
    if (run.status === 'running') {
      const pending = await pendingDecision(storage, live);
      if (pending) {
        run.status = 'waiting';
        run.decision = pending.preview;
        run.steps.push('Waiting for approval');
      }
    }
    if (run.status === 'completed') run.steps.push('Completed');
    if (run.status === 'failed') run.steps.push('Failed');
  }
  return recent;
}

export async function openChat(harness: Harness, storage: Storage, enabled: boolean,
  extension: ReturnType<typeof workspaceExtension>, catalog?: SkillCatalog) {
  const id = (await harness.snapshot(chat, context))?.conversationId;
  const conversation = id ? await harness.conversation(id, context) : enabled ? await harness.createConversation({
    ownership: { kind: 'ownerless' },
    agent: { model: chatModel, extensions: [extension], maxTurns },
    async init(tx, conversationId) { (await tx.doc(chat)).conversationId = conversationId; },
  }, context) : undefined;
  if (id && !conversation) throw new Error('Missing Chat conversation');
  if (conversation) {
    // Pi silently skips uninstalled names when resolving the agent.
    const selected = (await harness.snapshot(AgentDoc, conversation.id, context))?.extensions;
    if (!Array.isArray(selected) || selected.length !== 1 || selected[0] !== extension.name) {
      throw new Error('Unexpected Chat extension selection');
    }
    const agent = await conversation.agent(context);
    const reviewed = [taskTool, scheduleTool, statusTool, draftTool];
    if (agent.extensions.length !== 1 || agent.extensions[0] !== extension ||
        agent.tools.length !== reviewed.length || agent.tools.some((tool, i) =>
          tool.name !== reviewed[i] || tool !== extension.tools?.[i])) {
      throw new Error('Invalid Chat agent');
    }
  }
  // One bounded watch per Harness, not one remote transcript read per browser poll.
  const watch = await conversation?.watch(context, { min: 160, max: 160 });
  let view = watch?.value;
  watch?.start(async call => { if (call.kind === 'value') view = call.value; });
  // Check all pending pins before resume(), including inputs outside the bounded history watch.
  let paused: string | undefined;
  if (conversation) {
    const live = await harness.snapshot(LiveDoc, conversation.id, context);
    const inbox = await harness.snapshot(InboxDoc, conversation.id, context);
    try {
      if (live?.run) {
        await liveSkills(live.run.first, async id => (await storage.entry(conversation.id, id, context))?.entry, catalog);
      }
      for (const item of inbox?.items ?? []) {
        if (item.mode !== 'write') resolvePins((item.entry?.data as Admission)?.skills, catalog);
      }
    } catch { paused = 'Chat paused: pending skill instructions are missing or incompatible. Restore the reviewed packages before resuming.'; }
  }
  return {
    paused,
    close: () => watch?.stop(),
    async read() {
      return { enabled, runs: view ? await history(storage, view) : [], ...(paused ? { paused } : {}) };
    },
    async submit(input: unknown) {
      if (!enabled || !conversation) throw new HttpError(503);
      if (paused) throw new HttpError(409);
      if (!input || typeof input !== 'object' || Array.isArray(input)) throw new HttpError(400);
      const { requestId, text, decisionId, allow, skills: selected } = input as Record<string, unknown>;
      if (typeof decisionId === 'string' && typeof allow === 'boolean') {
        if (Object.keys(input).some(key => !['decisionId', 'allow', 'schedule', 'next'].includes(key))) throw new HttpError(400);
        const pending = await pendingDecision(storage, view?.docs[LiveDoc.definition.kind] as LiveState | undefined);
        if (!pending || pending.preview.id !== decisionId) throw new HttpError(409);
        const schedule = 'schedule' in input && allow && pending.preview.schedule && approvedRule(input.schedule, decisionId);
        const next = schedule ? resolveTime(schedule.date, schedule.time, schedule.zone) : undefined;
        if (allow && pending.preview.schedule) {
          if (!schedule || !('next' in input) || input.next !== next) throw new HttpError(400);
        } else if ('schedule' in input || 'next' in input) throw new HttpError(400);
        const result = await harness.signal(pending.taskId, decision, pending.key, schedule ? { allow, schedule, next } : { allow }, context);
        if (result !== 'delivered') throw new HttpError(409);
        return { decisionId };
      }
      if (Object.keys(input).some(key => !['requestId', 'text', 'skills'].includes(key))) throw new HttpError(400);
      if (typeof requestId !== 'string' || !uuidV4.test(requestId) || typeof text !== 'string' ||
          !text.trim() || text.length > messageLimit) throw new HttpError(400);
      const skills: SkillPin[] = [];
      if ('skills' in input) {
        if (!Array.isArray(selected) || selected.some(name => typeof name !== 'string') ||
            new Set(selected).size !== selected.length) throw new HttpError(400);
        try {
          for (const name of selected) {
            const skill = catalog?.resolve(name);
            if (!skill) throw new Error('Unavailable skill');
            skills.push({ name: skill.name, version: skill.version, digest: skill.digest });
          }
        } catch { throw new HttpError(400); }
      }
      await conversation.commit(async tx => {
        const prior = await tx.submissionByRequest(conversation.id, requestId);
        const inbox = await tx.doc(InboxDoc, conversation.id);
        if (prior) {
          const queued = inbox.items.find(item => item.id === prior.id);
          const entry = prior.entry ? await tx.entry(prior.entry) : undefined;
          const original = entry ? entry.model?.[0]?.content :
            queued && queued.mode !== 'write' ? queued.content : undefined;
          const originalData = (entry?.data ?? queued?.entry?.data) as Admission | undefined;
          const pins = originalData?.skills === undefined ? [] : originalData.skills;
          if (original !== text || !Array.isArray(pins) || pins.length !== skills.length ||
              pins.some((pin, i) => !isSkillPin(pin) || pin.name !== skills[i].name)) throw new HttpError(409);
          return;
        }
        // Keep a pending decision in the history window even when more inputs arrive.
        if (inbox.items.length >= historyLimit - 1) throw new HttpError(409);
        const queued = !!(await tx.doc(LiveDoc, conversation.id)).run;
        const data: Admission = { requestId, createdAt: Date.now(), queued, ...(skills.length ? { skills } : {}) };
        await conversation.admit(tx, {
          type: 'input', requestId, content: text, whenBusy: 'followUp', entry: { kind: 'owner.input', data },
        });
      }, context);
      return { requestId };
    },
  };
}
