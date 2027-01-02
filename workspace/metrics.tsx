import { ChevronRight } from "lucide-react";
import { useEffect, useState } from "react";
import type { readUsage } from "../src/chat-provider.ts";
import type { readJobMetrics } from "../src/schedules.ts";
import type { Workspace } from "../src/workspace.ts";
import { workMetrics } from "../src/workspace-counts.ts";
import { localDay } from "../src/schedule-time.ts";
import { readOwnerData } from "./use-workspace.ts";
import "./metrics.css";

type Report = {
  now: number;
  usage: Awaited<ReturnType<typeof readUsage>>;
  jobs: Awaited<ReturnType<typeof readJobMetrics>>;
};

function Comparison({
  title,
  rows,
}: {
  title: string;
  rows: [string, number | string, number | string][];
}) {
  return (
    <table aria-label={title}>
      <thead>
        <tr>
          <th scope="col">{title}</th>
          <th scope="col">Today</th>
          <th scope="col">Last 7 days</th>
        </tr>
      </thead>
      <tbody>
        {rows.map(([label, day, week]) => (
          <tr key={label}>
            <th scope="row">{label}</th>
            <td>{day.toLocaleString()}</td>
            <td>{week.toLocaleString()}</td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}

function Reports({ jobs, usage, now }: Report) {
  const day = usage.today,
    week = usage.last7Days;
  const price = (period: typeof day) =>
    period.cost == null
      ? "Unknown"
      : period.cost > 0 && period.cost < 0.0001
        ? "<$0.0001"
        : `$${period.cost.toFixed(4)}`;
  return (
    <>
      <div className="metric-reports">
        <section className="panel">
          <h2>Scheduled jobs</h2>
          <p>{jobs.unresolved} unresolved across all dates</p>
          <Comparison
            title="By due date"
            rows={[
              ["Delivered", jobs.today.delivered, jobs.last7Days.delivered],
              ["Failed", jobs.today.failed, jobs.last7Days.failed],
              ["Pending", jobs.today.pending, jobs.last7Days.pending],
              ["Retry attempts", jobs.today.retries, jobs.last7Days.retries],
            ]}
          />
          {jobs.partial && (
            <p className="metric-warning">
              Partial history. Older deliveries or retries may be missing.
            </p>
          )}
          <small>
            Each reminder or brief counts once. Retries are extra attempts, not
            new jobs.
          </small>
        </section>
        <section className="panel">
          <h2>AI usage</h2>
          <p>Chat · {usage.model}</p>
          <Comparison
            title="App only"
            rows={[
              ["Model calls", day.calls, week.calls],
              ["Input tokens", day.input ?? "Unknown", week.input ?? "Unknown"],
              [
                "Output tokens",
                day.output ?? "Unknown",
                week.output ?? "Unknown",
              ],
              ["Missing receipts", day.missing, week.missing],
              ["Est. cost", price(day), price(week)],
            ]}
          />
          {week.partial && (
            <p className="metric-warning">
              Partial history for{" "}
              {day.partial ? "both periods" : "the last 7 days"}. Earlier calls
              may be missing.
            </p>
          )}
          {week.missing > 0 && (
            <p className="metric-warning">
              Only reported tokens are counted. Missing receipts leave the total
              cost unknown.
            </p>
          )}
          <small>
            Cloudflare daily quotas reset at 00:00 UTC. Chat’s spending cap does
            not reset. Account balances aren’t available here.
          </small>
        </section>
      </div>
      <small>
        Jobs and usage checked {new Date(now).toLocaleString()} · Last 7 days
        includes today.
      </small>
    </>
  );
}

export function Metrics({
  workspace,
  today,
  refreshId,
  denied,
}: {
  workspace: Workspace;
  today: string;
  refreshId: number;
  denied: (response: Response) => boolean;
}) {
  const zone = Intl.DateTimeFormat().resolvedOptions().timeZone;
  const [report, setReport] = useState<Report | null>();
  useEffect(() => {
    setReport(undefined);
    return readOwnerData<Report>(
      `/api/workspace?metrics=${encodeURIComponent(zone)}`,
      denied,
      (data) => {
        if (
          !Number.isSafeInteger(data?.now) ||
          !Number.isFinite(new Date(data.now).getTime())
        )
          throw Error();
        if (
          !data.jobs?.today ||
          !data.jobs.last7Days ||
          !data.usage?.today ||
          !data.usage.last7Days
        )
          throw Error();
        setReport(data);
      },
      () => setReport(null)
    );
  }, [today, zone, refreshId, denied]);
  const reportDay = report ? localDay(report.now, zone) : today;
  const work = workMetrics(workspace, reportDay, zone);
  return (
    <>
      <div className="heading">
        <div>
          <a className="back" href="#more">
            ‹ More
          </a>
          <h1>Metrics</h1>
        </div>
        <small>
          {reportDay} · {zone.replaceAll("_", " ")}
        </small>
      </div>
      <section className="panel work-summary">
        <div>
          <h2>Open tasks</h2>
          <dl>
            <div>
              <dt>Total open</dt>
              <dd>{work.open}</dd>
            </div>
            <div>
              <dt>Overdue</dt>
              <dd className={work.overdue ? "overdue-count" : undefined}>
                {work.overdue}
              </dd>
            </div>
          </dl>
          <small>Includes unassigned tasks and archived projects.</small>
        </div>
        <div>
          <h2>Completed tasks</h2>
          <dl>
            <div>
              <dt>Today</dt>
              <dd>{work.completedToday}</dd>
            </div>
            <div>
              <dt>Last 7 days</dt>
              <dd>{work.completedLast7Days}</dd>
            </div>
          </dl>
          <small>Counts the latest completion of tasks still complete.</small>
        </div>
      </section>
      {report ? (
        <Reports {...report} />
      ) : report === null ? (
        <p role="alert">
          Jobs and usage unavailable. Select Refresh to try again.
        </p>
      ) : (
        <p role="status">Loading jobs and usage…</p>
      )}
      <section className="panel progress-list">
        <h2>Project progress</h2>
        <p>
          {work.projects.active} active · {work.projects.paused} paused ·{" "}
          {work.projects.completed} completed
        </p>
        {work.progress.length ? (
          <small>
            Completed tasks out of all non-cancelled tasks. Archived projects
            are hidden.
          </small>
        ) : (
          <p className="empty">No unarchived projects.</p>
        )}
        {work.progress.map(({ project, completed, total }) => (
          <a key={project.id} href={`#project/${project.id}`} className="task">
            <span>
              {project.title}
              <small>{project.status}</small>
            </span>
            {total > 0 ? (
              <>
                <progress
                  aria-label={`${project.title} completion`}
                  value={completed}
                  max={total}
                />
                {completed} / {total}
              </>
            ) : (
              "No tasks"
            )}
            <ChevronRight />
          </a>
        ))}
      </section>
    </>
  );
}
