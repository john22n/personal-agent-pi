import { ChevronRight } from 'lucide-react';
import type { Workspace } from '../src/workspace.ts';
import { workMetrics } from '../src/workspace-counts.ts';
import './metrics.css';

export function Metrics({ workspace, today }: { workspace: Workspace; today: string }) {
  const zone = Intl.DateTimeFormat().resolvedOptions().timeZone;
  const work = workMetrics(workspace, today, zone);
  const projects = new Map(workspace.projects.map(project => [project.id, project]));
  return <>
    <div className="heading"><div><a className="back" href="#more">‹ More</a><h1>Metrics</h1></div>
      <small>{today} · {zone.replaceAll('_', ' ')}</small></div>
    <section className="panel work-summary">
      <div><h2>Open tasks</h2><dl>
        <div><dt>Total open</dt><dd>{work.open}</dd></div>
        <div><dt>Overdue</dt><dd className={work.overdue ? 'overdue-count' : undefined}>{work.overdue}</dd></div>
      </dl><small>Includes unassigned tasks and archived projects.</small></div>
      <div><h2>Completed tasks</h2><dl>
        <div><dt>Today</dt><dd>{work.completedToday}</dd></div>
        <div><dt>Last 7 days</dt><dd>{work.completedWeek}</dd></div>
      </dl><small>Counts the latest completion of tasks still complete.</small></div>
    </section>
    <section className="panel progress-list">
      <h2>Project progress</h2>
      <p>{work.projects.active} active · {work.projects.paused} paused · {work.projects.completed} completed</p>
      {work.progress.length ? <small>Completed tasks out of all non-cancelled tasks. Archived projects are hidden.</small>
        : <p className="empty">No unarchived projects.</p>}
      {work.progress.map(({ id, completed, total }) => {
        const project = projects.get(id)!;
        return <a key={id} href={`#project/${id}`} className="task">
          <span>{project.title}<small>{project.status}</small></span>
          {total > 0 ? <><progress aria-label={`${project.title} completion`} value={completed} max={total}/>{completed} / {total}</> : 'No tasks'}
          <ChevronRight/>
        </a>;
      })}
    </section>
  </>;
}
