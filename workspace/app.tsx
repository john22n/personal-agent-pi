import { useEffect, useRef, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { CalendarDays, Check, ChevronRight, Circle, Ellipsis, ExternalLink, FolderClosed, Layers, ListChecks, LogOut, Moon, Monitor, Pencil, Plus, RefreshCw, Sun } from 'lucide-react';
import type { Project, Task, Workspace } from '../src/workspace.ts';
import { Editor } from './editor.tsx';
import './workspace.css';

function day(date: Date) {
  return [date.getFullYear(), String(date.getMonth() + 1).padStart(2, '0'), String(date.getDate()).padStart(2, '0')].join('-');
}

function App() {
  const [route, setRoute] = useState(location.hash);
  const [theme, setTheme] = useState(() => localStorage.getItem('appearance') || 'System');
  const [data, setData] = useState<Workspace>();
  const [error, setError] = useState('');
  const [loading, setLoading] = useState(true);
  const [today, setToday] = useState(() => day(new Date()));
  const [filter, setFilter] = useState('Open');
  const [editing, setEditing] = useState<Task | Project>();
  const [notice, setNotice] = useState('');
  const read = useRef<AbortController | null>(null);

  function denied(response: Response) {
    if (response.type !== 'opaqueredirect' && ![401, 403].includes(response.status)) return false;
    read.current?.abort();
    setLoading(false);
    setEditing(undefined);
    setNotice('');
    setData(undefined);
    setError(response.status === 403 ? 'Access denied' : 'Sign-in required');
    return true;
  }

  async function refresh() {
    read.current?.abort();
    const controller = read.current = new AbortController();
    setLoading(true);
    setToday(day(new Date()));
    try {
      const response = await fetch('/api/workspace', {
        redirect: 'manual', cache: 'no-store', signal: AbortSignal.any([controller.signal, AbortSignal.timeout(15000)]),
      });
      if (controller.signal.aborted || denied(response)) return;
      if (!response.ok) throw Error();
      const state = await response.json();
      if (!Array.isArray(state?.tasks) || !Array.isArray(state?.projects)) throw Error();
      if (!controller.signal.aborted) {
        setData(state);
        setError('');
      }
    } catch {
      if (!controller.signal.aborted) setError('Could not refresh your workspace.');
    } finally {
      if (!controller.signal.aborted) setLoading(false);
    }
  }

  useEffect(() => {
    const system = matchMedia('(prefers-color-scheme: dark)');
    function apply() {
      document.documentElement.dataset.theme = theme === 'System' ? (system.matches ? 'Dark' : 'Light') : theme;
    }
    apply();
    system.addEventListener('change', apply);
    localStorage.setItem('appearance', theme);
    return () => system.removeEventListener('change', apply);
  }, [theme]);
  useEffect(() => {
    function navigate() {
      setRoute(location.hash);
      setNotice('');
      window.scrollTo(0, 0);
      void refresh();
    }
    const clock = setInterval(() => setToday(day(new Date())), 30000);
    window.addEventListener('hashchange', navigate);
    window.addEventListener('focus', refresh);
    window.addEventListener('online', refresh);
    void refresh();
    return () => {
      clearInterval(clock);
      window.removeEventListener('hashchange', navigate);
      window.removeEventListener('focus', refresh);
      window.removeEventListener('online', refresh);
      read.current?.abort();
    };
  }, []);

  const tasks = data?.tasks ?? [];
  const projects = data?.projects ?? [];
  const project = projects.find(p => route === '#project/' + p.id);
  const showProjects = route === '#projects' || route.startsWith('#project/');
  const tab = route === '#more' ? 'More' : showProjects || route === '#workspace' ? 'Workspace' : 'Today';
  const title = project?.title ?? tab;
  const due = tasks.filter(t => t.status === 'open' && t.due && t.due <= today).sort((a,b) => a.due.localeCompare(b.due));
  const completed = tasks.filter(t => t.status === 'completed' && t.completedAt && day(new Date(t.completedAt)) === today);
  const total = due.length + completed.length;
  const openCount = (p: Project) => tasks.filter(t => t.projectId === p.id && t.status === 'open').length;

  function create() {
    const item = { id:crypto.randomUUID(), revision:0, title:'' };
    setEditing(route === '#projects' ? { ...item, description:'', reference:'', archived:false, status:'active' }
      : { ...item, projectId:project?.id ?? null, due:tab === 'Today' ? today : '', status:'open' });
  }

  function saved(record: Task | Project) {
    setEditing(undefined);
    setNotice(`Saved “${record.title}”.`);
    if ('due' in record && route === '#workspace' && filter !== 'All' && record.status !== filter.toLowerCase() && !editing?.revision) setFilter('All');
    void refresh();
  }

  function rows(items: Task[], empty: string) {
    if (!items.length) return <p className="empty">{empty}</p>;
    return items.map(task => {
      const parent = projects.find(p => p.id === task.projectId);
      return <button className="task" key={task.id} onClick={() => setEditing(task)}>
        {task.status === 'completed' ? <Check/> : <Circle/>}
        <span>{task.title}<small>{parent?.title ?? 'Unassigned'}{parent?.archived && ' (archived)'} · {task.status === 'open' ? task.due || 'No date' : task.status}</small></span><ChevronRight/>
      </button>;
    });
  }

  return <>
    <header><div className="bar">
      <a className="brand" href="#today"><span>π</span>Pi Agent</a>
      <nav aria-label="Main">{([['Today', '#today', CalendarDays], ['Workspace', '#workspace', Layers], ['More', '#more', Ellipsis]] as const).map(([name, href, Icon]) =>
        <a key={name} href={href} aria-current={tab === name ? 'page' : undefined}><Icon/>{name}</a>)}</nav>
      <button className="refresh" disabled={loading} onClick={refresh}><RefreshCw/> {loading ? 'Refreshing' : 'Refresh'}</button>
    </div></header>
    <main>
      {error && <div role="alert">{error} {data && 'Showing the last loaded data.'} {error.startsWith('Could') ? <button onClick={refresh}>Retry</button> : <a href="/">Reload</a>}</div>}
      {!data && loading && <p role="status">Loading your workspace…</p>}
      {data && <>
        <div className="heading"><div>
          {project ? <a className="back" href="#projects">‹ All projects</a> : <small>{new Date(today+'T12:00').toLocaleDateString('en-US', {weekday:'long', month:'long', day:'numeric'})}</small>}
          <h1>{title}</h1>
        </div>{tab !== 'More' && <button className="primary" onClick={create}><Plus/>{route === '#projects' ? 'New project' : 'New task'}</button>}</div>
        {notice && <p role="status">{notice}</p>}
        {editing && <Editor initial={editing} projects={projects} close={() => setEditing(undefined)} saved={saved} denied={denied}/>}
        {tab === 'More' ? <section className="panel"><h2>Appearance</h2><p>Choose how Pi looks on this device.</p>
          <div className="buttons">{([['System',Monitor], ['Light',Sun], ['Dark',Moon]] as const).map(([name,Icon]) =>
            <button key={name} aria-pressed={theme === name} onClick={() => setTheme(name)}><Icon/>{name}</button>)}</div>
          <a href="/cdn-cgi/access/logout"><LogOut/>Sign out</a></section>
        : tab === 'Today' ? <div className="columns"><div>
          {due.some(t => t.due < today) && <section className="late"><h2>Overdue</h2>{rows(due.filter(t => t.due < today), '')}</section>}
          <section><h2>Due today</h2>{rows(due.filter(t => t.due === today), 'Nothing due today.')}</section>
          {completed.length > 0 && <details><summary>Completed today · {completed.length}</summary>{rows(completed,'')}</details>}
        </div><aside className="panel"><h2>Daily progress</h2><strong>{completed.length} of {total} done</strong><progress value={completed.length} max={total || 1} aria-label="Daily progress"/><p>{due.length} remaining</p><a href="#workspace">All tasks <ChevronRight/></a></aside></div>
        : project ? <><div className="panel"><button className="edit" onClick={() => setEditing(project)}><Pencil/>Edit project</button><small>{project.status}{project.archived && ' · Archived'}</small><p>{project.description}</p>
          {project.reference && <a href={project.reference} target="_blank" rel="noopener noreferrer">Open reference <ExternalLink/></a>}</div>
          <section><h2>Project tasks</h2>{rows(tasks.filter(t => t.projectId === project.id), 'No tasks in this project yet.')}</section></>
        : route.startsWith('#project/') ? <a href="#projects">Project not found. View all projects</a>
        : <><div className="tabs"><a href="#workspace" aria-current={!showProjects ? 'page' : undefined}><ListChecks/>Tasks</a><a href="#projects" aria-current={showProjects ? 'page' : undefined}><FolderClosed/>Projects</a></div>
          {showProjects ? <div className="projects">{projects.length === 0 && <p className="empty">No projects yet.</p>}{projects.map(p =>
            <a className="panel" key={p.id} href={'#project/'+p.id}><span>{p.title}<small>{p.archived ? 'Archived' : p.status} · {openCount(p)} open</small></span><ChevronRight/></a>)}</div>
          : <><div className="buttons">{['Open','Completed','Cancelled','All'].map(f => <button key={f} aria-pressed={filter === f} onClick={() => setFilter(f)}>{f}</button>)}</div>
            {rows(tasks.filter(t => filter === 'All' || t.status === filter.toLowerCase()), 'No tasks in this view.')}</>}
        </>}
      </>}
    </main>
  </>;
}

createRoot(document.getElementById('root')!).render(<App/>);
