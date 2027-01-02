import { memo, useEffect, useRef, useState } from 'react';
import Markdown from 'react-markdown';
import { Activity, ArrowLeft, ArrowUp, Bell, Bookmark, Check, ChevronDown, ChevronRight, Layers, ListPlus, MessageCircle, X } from 'lucide-react';
import type { ChatRun } from '../src/chat.ts';
import { messageLimit } from '../src/chat-limits.ts';
import type { Rule } from '../src/schedule-types.ts';
import { resolveTime } from '../src/schedule-time.ts';
import { Preview, ScheduleEditor } from './schedule-editor.tsx';
import { DraftCard, draftLabels, useDrafts } from './drafts.tsx';
import './chat.css';

const Answer = memo(function Answer({ text }: { text: string }) {
  return <div className="answer"><Markdown components={{
    img: ({ alt }) => <>{alt}</>,
    a: ({ children, href }) => href && /^https?:\/\//i.test(href)
      ? <a href={href} target="_blank" rel="noopener noreferrer">{children}</a>
      : <>{children}</>,
  }}>{text}</Markdown></div>;
});

type Snapshot = { enabled: boolean; runs: ChatRun[]; paused?: string };
type Input = { requestId: string; text: string; skills: string[] };
type Pending = { kind: 'restored'; requestId: string; skills: string[] } | { kind: 'message'; input: Input };
type Decision = { decisionId: string; allow: boolean; schedule?: Rule; next?: number };
const pendingKey = 'pi.pendingRequest';
const label = { accepted: 'Accepted', queued: 'Queued', running: 'Running', waiting: 'Review needed', completed: 'Completed', failed: 'Failed' };
const active = (run: ChatRun) => run.status !== 'completed' && run.status !== 'failed';

type ChatProps = {
  visible: boolean; activity: boolean; refreshId: number; denied: (response: Response) => boolean;
};

function useChatDelivery({ visible, refreshId, denied }: Omit<ChatProps, 'activity'>) {
  const [data, setData] = useState<Snapshot>();
  const [draft, setDraft] = useState('');
  const [selection, setSelection] = useState<string[]>([]);
  // Older tabs stored only the UUID. Message text stays in memory.
  const [pending, setPending] = useState<Pending | undefined>(() => {
    const [requestId, ...skills] = (sessionStorage.getItem(pendingKey) ?? '').split(',');
    return requestId ? { kind: 'restored', requestId, skills } : undefined;
  });
  const message = pending?.kind === 'message' ? pending.input : undefined;
  const pendingId = pending?.kind === 'restored' ? pending.requestId : message?.requestId;
  const [sending, setSending] = useState(false);
  const [offline, setOffline] = useState(false);
  const [notice, setNotice] = useState('');
  const [revision, setRevision] = useState(0);

  function clearPending() {
    sessionStorage.removeItem(pendingKey);
    setPending(undefined);
    setNotice('');
  }

  useEffect(() => {
    if (!visible || sending) return;
    const controller = new AbortController();
    let timer: number;
    let misses = 0;
    async function load() {
      try {
        const response = await fetch('/api/chat', { cache: 'no-store', redirect: 'manual',
          signal: AbortSignal.any([controller.signal, AbortSignal.timeout(15000)]) });
        if (controller.signal.aborted || denied(response)) return;
        if (!response.ok) throw Error();
        const snapshot: Snapshot = await response.json();
        if (controller.signal.aborted) return;
        setData(snapshot);
        setOffline(false);
        // The watch may trail admission. Bound fast reads for lost submissions or IDs outside recent history.
        const missing = pendingId && !snapshot.runs.some(r => r.requestId === pendingId);
        const confirming = missing && ++misses <= 12;
        if (message && misses === 13) setNotice('Message not visible in recent activity. Check before retrying.');
        const running = snapshot.runs.some(r => active(r) && r.status !== 'waiting');
        timer = window.setTimeout(load, confirming || running ? 900 : 30000);
      } catch {
        if (!controller.signal.aborted) setOffline(true);
      }
    }
    void load();
    return () => { controller.abort(); clearTimeout(timer); };
  }, [visible, refreshId, denied, pendingId, message, sending, revision]);

  // Never silently turn a partially retyped retry into a new message.
  const delivered = !!pendingId && data?.runs.some(run => run.requestId === pendingId);
  useEffect(() => {
    if (delivered && !sending && !draft) clearPending();
  }, [delivered, sending, draft]);

  async function submit(command: Input | Decision) {
    if (sending) return;
    setSending(true);
    setNotice('');
    try {
      if ('text' in command) {
        setPending({ kind: 'message', input: command });
        sessionStorage.setItem(pendingKey, [command.requestId, ...command.skills].join(','));
        setSelection([]);
      }
      const response = await fetch('/api/chat', { method: 'POST', redirect: 'manual',
        headers: { 'content-type': 'application/json' }, body: JSON.stringify(command), signal: AbortSignal.timeout(15000) });
      if (denied(response)) return;
      if ([400, 409, 413].includes(response.status)) {
        if ('text' in command) {
          if (pendingId === command.requestId) setPending({ kind: 'restored', requestId: command.requestId, skills: command.skills });
          else { clearPending(); setSelection(command.skills); }
          setDraft(command.text);
        }
        setNotice(response.status === 400 && 'schedule' in command ? 'Schedule not confirmed. Check the time zone and preview before trying again.'
          : response.status === 409 ? 'This request changed. Check the latest activity.'
          : 'Could not accept this request. Check the message and try again.');
      } else if (!response.ok) throw Error();
    } catch {
      setNotice('Could not confirm delivery. Check the latest activity.');
    } finally {
      setSending(false);
      setRevision(n => n + 1);
    }
  }

  return { data, draft, setDraft, pending, message, pendingId, sending, offline, notice, delivered,
    selection, setSelection, clearPending, submit, reconnect: () => setRevision(n => n + 1) };
}

const guides = new Map([
  ['managing-work', { short: 'Work', icon: ListPlus, hint: 'Propose a task for your approval.' }],
  ['managing-memory', { short: 'Memory', icon: Bookmark, hint: 'Learn how to save or forget a preference.' }],
  ['reviewing-status', { short: 'Status', icon: Activity, hint: 'Share recent schedule and delivery status with OpenAI.' }],
  ['managing-schedules', { short: 'Schedules', icon: Bell, hint: 'Propose a reminder or daily brief for approval.' }],
]);
const title = (name: string) => name.charAt(0).toUpperCase() + name.slice(1).replaceAll('-', ' ');

function useSkillPicker(props: ChatProps, enabled: boolean, locked: boolean,
  selection: string[], setSelection: (names: string[]) => void) {
  const { visible, activity, denied, refreshId } = props;
  const [catalog, setCatalog] = useState<{ name: string; description: string }[] | null>();
  const [search, setSearch] = useState<string>();
  const query = search?.trim().toLowerCase().replace(/^\//, '') ?? '';
  const matches = catalog?.filter(skill => title(skill.name).toLowerCase().includes(query.replaceAll('-', ' '))) ?? [];
  const picker = useRef<HTMLDivElement>(null);
  const composer = useRef<HTMLTextAreaElement>(null);

  useEffect(() => {
    if (!visible || !enabled) return;
    const controller = new AbortController();
    fetch('/api/skills', { cache: 'no-store', redirect: 'manual', signal: AbortSignal.any([controller.signal, AbortSignal.timeout(15000)]) })
      .then(async response => {
        if (controller.signal.aborted || denied(response)) return;
        if (!response.ok) throw Error();
        const items = await response.json();
        if (!controller.signal.aborted) setCatalog(items);
      }).catch(() => { if (!controller.signal.aborted) setCatalog(null); });
    return () => controller.abort();
  }, [visible, enabled, denied, refreshId]);

  const canPick = enabled && !locked && !!catalog?.length;
  const open = canPick && search !== undefined;
  useEffect(() => {
    if (!visible || activity || !canPick) setSearch(undefined);
  }, [visible, activity, canPick]);
  useEffect(() => {
    if (!open) return;
    function outside(event: PointerEvent) {
      if (!picker.current?.contains(event.target as Node)) setSearch(undefined);
    }
    document.addEventListener('pointerdown', outside);
    return () => document.removeEventListener('pointerdown', outside);
  }, [open]);

  function toggle(name: string) {
    setSelection(selection.includes(name) ? selection.filter(item => item !== name) : [...selection, name]);
    setSearch('');
  }
  function close() {
    setSearch(undefined);
    composer.current?.focus();
  }

  const menu = !!catalog?.length && <div ref={picker} onKeyDown={e => { if (e.key === 'Escape') close(); }} onBlur={e => {
    if (e.relatedTarget && !e.currentTarget.contains(e.relatedTarget)) setSearch(undefined);
  }}>
    {open && <div className="skill-menu" role="group" aria-label="Choose skills">
      <div className="skill-tools"><strong>Choose skills</strong><button type="button" aria-label="Close skill menu" onClick={close}><X/></button></div>
      <input autoFocus autoComplete="off" aria-label="Search skills" placeholder="Search skills or type /work…" value={search}
        onChange={e => setSearch(e.target.value)} onKeyDown={e => {
          if (e.key !== 'Enter' || e.nativeEvent.isComposing) return;
          e.preventDefault();
          if (matches[0]) toggle(matches[0].name);
        }}/>
      {!matches.length && <p>No matching skill. Try work, memory, schedules or status.</p>}
      {matches.map(({ name, description }) => {
        const guide = guides.get(name);
        const Icon = guide?.icon ?? Layers;
        return <button type="button" className="skill-option" key={name} aria-pressed={selection.includes(name)} onClick={() => toggle(name)}>
          <Icon/><span>{query ? '/' + name : title(name)}<small>{guide?.hint ?? description}</small></span>
          <span>{selection.includes(name) && <Check/>}</span>
        </button>;
      })}
      <div className="skill-tools"><button type="button" disabled={!selection.length} onClick={() => setSelection([])}>Clear all</button>
        <small aria-live="polite">{selection.length} selected</small><button type="button" className="primary" onClick={close}>Done</button></div>
    </div>}
    <button type="button" className="skill-trigger" disabled={!canPick} aria-expanded={open}
      onClick={() => open ? close() : setSearch('')}><Layers/>Skills<ChevronDown/></button>
  </div>;
  return { composer, menu, canPick, openSearch: () => setSearch(''), unavailable: enabled && catalog === null };
}

function ScheduleProposal({ initial, initialNext, blocked, submit }: {
  initial: Rule; initialNext: number; blocked: boolean; submit: (command: Decision) => Promise<void>;
}) {
  const [editing,setEditing] = useState(false);
  const [rule,setRule] = useState(initial);
  const next = resolveTime(rule.date,rule.time,rule.zone);
  const mismatch = !Number.isFinite(next) || (rule.date === initial.date && rule.time === initial.time &&
    rule.zone === initial.zone && next !== initialNext);
  return <div className="decision">
    <strong>{rule.kind==='brief'?'Schedule daily brief':'Schedule reminder'}?</strong><p>{rule.title}</p>
    {mismatch ? <p role="alert">This device cannot verify the proposed time. Edit the time zone before confirming.</p>
      : <Preview rule={rule} next={next}/>}
    {rule.preferences && <small>{Object.values(rule.preferences).filter(Boolean).join(' · ')}</small>}
    {next<=Date.now() && <p role="alert">This time has passed. Edit before confirming.</p>}
    <div><button className="primary" disabled={blocked || mismatch || next<=Date.now()} onClick={()=>submit({decisionId:rule.id,allow:true,schedule:rule,next})}>Confirm schedule</button>
      <button disabled={blocked} onClick={()=>setEditing(true)}>Edit</button>
      <button disabled={blocked} onClick={()=>submit({decisionId:rule.id,allow:false})}>Decline</button></div>
    <small>Pi shares the result with OpenAI to finish the reply. Delivery stays in the app.</small>
    {editing && <ScheduleEditor initial={rule} close={()=>setEditing(false)} review={updated=>{setRule(updated);setEditing(false);}}/>}
  </div>;
}

export function Chat(props: ChatProps) {
  const { visible, activity } = props;
  const { data, draft, setDraft, pending, message, pendingId, sending, offline, notice, delivered,
    selection, setSelection, clearPending, submit, reconnect } = useChatDelivery(props);
  const blocked = sending || offline || !data?.enabled || !!data.paused;
  const selected = pending?.kind === 'restored' ? pending.skills : selection;
  const { composer, menu, canPick, openSearch, unavailable } = useSkillPicker(props, !!data?.enabled, blocked || !!pending, selection, setSelection);
  const history = useRef<HTMLDivElement>(null);
  const runs = data?.runs ?? [];
  const drafts = useDrafts(props, visible ? runs.flatMap(run => run.draftIds ?? []).join(',') : '');
  const current = runs.find(active) ?? runs.at(-1);
  const busy = current && active(current);
  const usage = current?.usage;

  useEffect(() => {
    const pane = history.current;
    if (!pane) return;
    function revealLatest() {
      if (!pane?.clientHeight) return;
      const decision = pane.querySelector('.decision');
      const latestDraft = pane.querySelector('article:last-child .draft-card');
      if (decision) decision.scrollIntoView({ block: 'nearest' });
      else if (latestDraft && latestDraft.clientHeight + 32 > pane.clientHeight) latestDraft.scrollIntoView({ block: 'start' });
      else pane.scrollTop = pane.scrollHeight;
    }
    const observer = new ResizeObserver(revealLatest);
    observer.observe(pane);
    return () => observer.disconnect();
  }, [visible, activity, pending, current?.requestId, current?.status, drafts.records?.length]);

  if (!visible) return null;
  const restoring = pending?.kind === 'restored';
  const canSend = !blocked && !busy && !message && !delivered && !!draft.trim();
  return <div className={'chat-grid' + (activity ? ' show-activity' : '')}>
    <div className="conversation">
      <div className="chat-title"><h1>Chat</h1><a href="#activity"><Activity/>Activity<ChevronRight/></a></div>
      <div className="chat-history" ref={history} tabIndex={0} aria-label="Conversation">
        {!data && !offline && <p>Loading conversation…</p>}
        {data && !runs.length && !pending && <div className="welcome">
          <span className="pi-mark">π</span><h2>What’s on your mind?</h2>
          {data.enabled ? <>{['Help me think through a decision', 'Create a task to plan a weekend hike'].map((text, index) =>
            <button key={text} onClick={() => { setDraft(text); composer.current?.focus(); }}>
              {index ? <ListPlus/> : <MessageCircle/>}{text}<ChevronRight/>
            </button>)}</> : <a href="#workspace">Open Workspace <ChevronRight/></a>}
        </div>}
        {runs.map(run => <article key={run.requestId}>
          <div className="question">{!!run.skills?.length && <small>{run.skills.map(s => title(s.name)).join(' · ')}</small>}{run.text}</div>
          <div className="reply"><span className="pi-mark">π</span><div>
            {run.answer && <Answer text={run.answer}/>}
            {run.draftIds?.map(id => {
              const record = drafts.records?.find(row => row.id === id);
              return record ? <DraftCard key={id} draft={record} board={drafts}/>
                : <small key={id}>{drafts.failed || drafts.records ? 'Draft unavailable.' : 'Loading draft…'}</small>;
            })}
            {run.steps.includes('Schedule saved') && <><a href="#today">View Today <ChevronRight/></a><a href="#schedules">Manage schedules <ChevronRight/></a></>}
            {run.status === 'failed' ? <><p role="alert">{run.error || 'Chat stopped before completing.'}</p><a href="#workspace">Open Workspace <ChevronRight/></a></>
            : run.decision?.schedule ? <ScheduleProposal key={run.decision.id} initial={run.decision.schedule} initialNext={run.decision.next} blocked={blocked} submit={submit}/>
            : run.decision ? <div className="decision">
              <strong>Add this task to Workspace?</strong><p>{run.decision.title}</p>
              <div><button className="primary" disabled={blocked} onClick={() => submit({ decisionId: run.decision!.id, allow: true })}><Check/>Add task</button>
                <button disabled={blocked} onClick={() => submit({ decisionId: run.decision!.id, allow: false })}>Decline</button></div>
              <small>The task stays in Workspace. Pi shares the result with OpenAI to finish the reply.</small>
            </div> : !run.answer && <p>{label[run.status]}</p>}
          </div></div>
        </article>)}
        {message && !delivered && <div className="question">{!!message.skills.length && <small>{message.skills.map(title).join(' · ')}</small>}{message.text}</div>}
      </div>
      <div className="compose">
        {drafts.error}
        {notice && <p role="alert">{notice}</p>}
        {message && notice && !blocked && !delivered && <button onClick={() => submit(message)}>Retry same request</button>}
        {delivered && draft ? <>
          <p>Original message received. Your draft hasn’t been sent.</p>
          <button onClick={() => setDraft('')}>Discard draft</button>
          <button onClick={clearPending}>Use as new message</button>
        </> : !delivered && <>
          {restoring && data && <p>Delivery unconfirmed. Retype the original message to retry with the same ID.</p>}
          {pending && (restoring || notice) && !sending && <button onClick={clearPending}>Dismiss pending request</button>}
        </>}
        {data?.paused ? <p role="alert">{data.paused}</p> : data && !data.enabled && <p>Chat is disabled. Today and Workspace still work.</p>}
        {unavailable && <small>Skills unavailable. Refresh to try again.</small>}
        <form onSubmit={event => {
          event.preventDefault();
          if (!canSend) return;
          void submit({ requestId: pendingId ?? crypto.randomUUID(), text: draft.trim(), skills: selected });
          setDraft('');
        }}>
          {!!selected.length && <div className="skill-chips" aria-label="Selected skills">{selected.map(name =>
            <button type="button" key={name} disabled={!!pending} aria-label={pending ? title(name) : `Remove ${title(name)}`}
              onClick={() => setSelection(selection.filter(item => item !== name))}>{guides.get(name)?.short ?? name}{!pending && <X/>}</button>)}</div>}
          <textarea ref={composer} aria-label="Message Pi" maxLength={messageLimit} rows={2} value={draft} readOnly={!!message}
            placeholder={busy ? 'Draft your next message…' : 'Message Pi…'} onChange={e => {
              const { value, selectionStart: pos } = e.currentTarget;
              const input = e.nativeEvent as InputEvent;
              if (canPick && input.inputType === 'insertText' && input.data === '/' && !input.isComposing && /(?:^|\s)\/$/.test(value.slice(0, pos))) {
                setDraft(value.slice(0, pos - 1) + value.slice(pos));
                e.currentTarget.setSelectionRange(pos - 1, pos - 1);
                openSearch();
              } else setDraft(value);
            }}
            onKeyDown={e => {
              if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing && matchMedia('(pointer:fine)').matches) {
                e.preventDefault(); e.currentTarget.form?.requestSubmit();
              }
            }}/>
          <div className="skill-tools">
            {menu || <span/>}
            <button className="primary" aria-label="Send message" disabled={!canSend}><ArrowUp/></button>
          </div>
        </form>
        <small aria-live="polite">{sending ? 'Sending…' : pending && !delivered ? 'Confirming delivery' : current?.decision ? 'Review the proposal before sending another message' : selected.includes('reviewing-status') ? 'Recent schedule titles and status may be shared with OpenAI.' : selected.length ? 'Skills apply to this message only. Changes need approval.' : canPick ? 'Choose Skills or type / to search.' : current ? label[current.status] : 'Pi will ask before adding tasks.'}{draft.length >= messageLimit * 0.9 && ` · ${draft.length}/${messageLimit}`}</small>
      </div>
    </div>
    <aside className="run-panel">
      <div className="chat-title"><h2><Activity/>Activity</h2><a href="#chat"><ArrowLeft/>Chat</a></div>
      {data?.paused && <p role="alert">{data.paused}</p>}
      {current ? <>
        <small>Request {current.requestId.slice(0, 8)} · {new Date(current.createdAt).toLocaleTimeString([], { hour:'numeric', minute:'2-digit' })}</small>
        {current.skills?.map(skill => <small key={skill.name}>{title(skill.name)} · v{skill.version}</small>)}
        <ol>{current.steps.map((step, i) => <li key={i}>{step === 'Completed' && current.draftIds?.length ? 'Reply completed' : step}</li>)}</ol>
        {current.draftIds?.map(id => {
          const row = drafts.records?.find(item => item.id === id);
          return row && <small key={id}>{row.title} · {draftLabels[row.status]}</small>;
        })}
        {current.error && <p role="alert">{current.error}</p>}
        {current.decision && <a href="#chat">Review in Chat <ChevronRight/></a>}
        <div className="usage"><strong>Usage</strong>
          <p>{usage && usage.input + usage.output > 0 ? `${usage.partial ? 'Partial count: ' : ''}${usage.input} input · ${usage.output} output tokens` : 'Token count unknown'}</p>
          <small>{usage?.cost == null ? 'Cost unknown' : `Estimated cost · $${usage.cost.toFixed(6)}`}</small>
        </div>
      </> : <p>Follow your request here, from the first step to the final reply.</p>}
    </aside>
    {offline && <div className="chat-offline" role="alert">Chat disconnected. <button onClick={reconnect}>Reconnect</button></div>}
  </div>;
}
