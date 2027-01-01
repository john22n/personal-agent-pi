import { useState } from 'react';
import * as Dialog from '@radix-ui/react-dialog';
import type { Project, Task } from '../src/workspace.ts';

type Item = Task | Project;

export function Editor({ initial, projects, close, saved, denied, refresh }: {
  initial: Item;
  projects: Project[];
  refresh: () => Promise<void>;
  close: () => void;
  saved: (record: Item) => void;
  denied: (response: Response) => boolean;
}) {
  const [opener] = useState(() => document.activeElement as HTMLElement);
  const [draft, setDraft] = useState(initial);
  const [commandId, setCommandId] = useState(() => crypto.randomUUID());
  const [current, setCurrent] = useState<Item>();
  const [warning, setWarning] = useState<number>();
  const [pending, setPending] = useState(false);
  const [error, setError] = useState('');
  const kind = 'due' in draft ? 'task' : 'project';

  function edit(record: Item) {
    setCommandId(crypto.randomUUID());
    setDraft(record);
    setWarning(undefined);
    setError('');
  }

  async function save() {
    setPending(true);
    setError('');
    try {
      const response = await fetch('/api/workspace', {
        method: 'POST', redirect: 'manual', signal: AbortSignal.timeout(15000),
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ commandId, kind, record: draft, confirmOpen: warning }),
      });
      if (denied(response)) return;
      if (response.status === 400) {
        setError('Check your fields. The workspace may also have reached its size limit.');
        return;
      }
      const result = await response.json();
      if (response.status === 409) {
        setCommandId(crypto.randomUUID());
        if (result.current) void refresh();
        setCurrent(result.current);
        setWarning(result.open);
      } else if (response.ok && result.id === draft.id) {
        saved(result);
      } else throw Error();
    } catch {
      setError('Could not confirm the save. Retry here to check for an earlier save.');
    } finally {
      setPending(false);
    }
  }

  return <Dialog.Root open onOpenChange={open => { if (!open && !pending) close(); }}>
    <Dialog.Portal>
      <Dialog.Overlay className="overlay"/>
      <Dialog.Content className="dialog panel" aria-describedby={undefined} onPointerDownOutside={e => e.preventDefault()}
        onCloseAutoFocus={e => { e.preventDefault(); opener.focus(); }}>
        <Dialog.Title>{draft.revision ? 'Edit' : 'New'} {kind}</Dialog.Title>
        <form onSubmit={e => { e.preventDefault(); if (!pending && !current && warning === undefined) void save(); }}>
          <fieldset disabled={pending}>
            <label>Title<input required maxLength={100} value={draft.title} onChange={e => edit({...draft, title:e.target.value})}/></label>
            {'due' in draft ? <>
              <label>Project<select value={draft.projectId ?? ''} onChange={e => edit({...draft, projectId:e.target.value || null})}>
                <option value="">Unassigned</option>
                {draft.projectId && !projects.some(p => p.id === draft.projectId) &&
                  <option value={draft.projectId}>Assigned project (name unavailable)</option>}
                {projects.map(p => <option key={p.id} value={p.id}>{p.title}{p.archived && ' (archived)'}</option>)}
              </select></label>
              <label>Due date<input type="date" max="9999-12-31" value={draft.due} onChange={e => edit({...draft, due:e.target.value})}/></label>
              <label>Status<select value={draft.status} onChange={e => edit({...draft, status:e.target.value as Task['status']})}>
                <option value="open">Open</option><option value="completed">Completed</option><option value="cancelled">Cancelled</option>
              </select></label>
            </> : <>
              <label>Description<textarea maxLength={1000} rows={3} value={draft.description} onChange={e => edit({...draft, description:e.target.value})}/></label>
              <label>Reference link<input type="url" placeholder="https://" pattern="[Hh][Tt][Tt][Pp][Ss]?://.+" maxLength={500} value={draft.reference} onChange={e => edit({...draft, reference:e.target.value})}/></label>
              <label>Status<select value={draft.status} onChange={e => edit({...draft, status:e.target.value as Project['status']})}>
                <option value="active">Active</option><option value="paused">Paused</option><option value="completed">Completed</option>
              </select></label>
              <label className="archive"><input type="checkbox" checked={draft.archived} onChange={e => edit({...draft, archived:e.target.checked})}/>Archived</label>
            </>}
            {error && <p role="alert">{error}</p>}
            {current && <div className="conflict" role="alert">
              <strong>A newer version is saved</strong>
              <p>{current.title} · {current.status}</p>
              {'due' in current ? <p>{projects.find(p => p.id === current.projectId)?.title ?? (current.projectId ? 'Another project' : 'Unassigned')} · {current.due || 'No date'}</p>
                : <p>{current.archived ? 'Archived' : 'Not archived'}<br/>{current.description}<br/>{current.reference}</p>}
              <button type="button" onClick={() => { edit(current); setCurrent(undefined); }}>Load saved version</button>
              <button type="button" onClick={() => { edit({...draft, revision:current.revision}); setCurrent(undefined); }}>Keep my draft for review</button>
            </div>}
            {warning !== undefined && <p role="alert">{warning} open {warning === 1 ? 'task remains' : 'tasks remain'} in this project. Tasks will stay unchanged.</p>}
            <footer><Dialog.Close type="button">Cancel</Dialog.Close>
              {warning !== undefined ? <button type="button" className="primary" onClick={save}>Confirm and save</button>
                : !current && <button className="primary" disabled={!draft.title.trim()}>{pending ? 'Saving…' : 'Save '+kind}</button>}
            </footer>
          </fieldset>
        </form>
      </Dialog.Content>
    </Dialog.Portal>
  </Dialog.Root>;
}
