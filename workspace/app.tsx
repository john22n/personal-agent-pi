import { useCallback, useEffect, useState } from "react";
import { createRoot } from "react-dom/client";
import {
  CalendarDays,
  Check,
  ChevronRight,
  Circle,
  Ellipsis,
  ExternalLink,
  FolderClosed,
  Layers,
  ListChecks,
  LogOut,
  MessageCircle,
  Moon,
  Monitor,
  Pencil,
  Plus,
  RefreshCw,
  Sun,
} from "lucide-react";
import type { Project, Task } from "../src/workspace.ts";
import { countOpenTasks } from "../src/workspace-counts.ts";
import { Editor } from "./editor.tsx";
import { WorkspaceLayout } from "./layout.tsx";
import { useTheme } from "./use-theme.ts";
import { localDateKey, useWorkspace } from "./use-workspace.ts";
import "./workspace.css";
import { Chat } from "./chat.tsx";
import { DraftQueue } from "./drafts.tsx";
import { MemoryPage } from "./memory.tsx";
import { ScheduleBoard } from "./schedules.tsx";
import { Scores } from "./scores.tsx";
import { Metrics } from "./metrics.tsx";
import { HealthPanel } from "./health.tsx";

type Filter = Task["status"] | "all";
const filters: [Filter, string][] = [
  ["open", "Open"],
  ["completed", "Completed"],
  ["cancelled", "Cancelled"],
  ["all", "All"],
];

function parseRoute(hash: string) {
  const projectId = hash.startsWith("#project/")
    ? hash.slice("#project/".length)
    : undefined;
  const showProjects = hash === "#projects" || projectId !== undefined;
  const morePage = ["#memory", "#schedules", "#metrics"].find(
    (page) => page === hash
  );
  return {
    projectId,
    showProjects,
    morePage,
    projectList: hash === "#projects",
    taskList: hash === "#workspace",
    tab:
      hash === "#more" || morePage
        ? "More"
        : showProjects || hash === "#workspace"
          ? "Workspace"
          : hash === "#today"
            ? "Today"
            : "Chat",
    activity: hash === "#activity",
  };
}

function App() {
  const [route, setRoute] = useState(() => parseRoute(location.hash));
  const [theme, setTheme] = useTheme();
  const [filter, setFilter] = useState<Filter>("open");
  const [editing, setEditing] = useState<Task | Project>();
  const [notice, setNotice] = useState("");
  const onDenied = useCallback(() => {
    setEditing(undefined);
    setNotice("");
  }, []);
  const {
    data,
    error,
    loading,
    today,
    refresh,
    refreshId,
    denied,
    accessDenied,
  } = useWorkspace(onDenied);

  useEffect(() => {
    function navigate() {
      setRoute(parseRoute(location.hash));
      setNotice("");
      window.scrollTo(0, 0);
      void refresh();
    }
    window.addEventListener("hashchange", navigate);
    return () => window.removeEventListener("hashchange", navigate);
  }, [refresh]);

  const tasks = data?.tasks ?? [];
  const projects = data?.projects ?? [];
  const project = projects.find((p) => route.projectId === p.id);
  const { showProjects, tab } = route;
  const title = project?.title ?? tab;
  const due = tasks
    .filter((t) => t.status === "open" && t.due && t.due <= today)
    .sort((a, b) => a.due.localeCompare(b.due));
  const completed = tasks.filter(
    (t) =>
      t.status === "completed" &&
      t.completedAt &&
      localDateKey(new Date(t.completedAt)) === today
  );
  const total = due.length + completed.length;

  function create() {
    const item = { id: crypto.randomUUID(), revision: 0, title: "" };
    setEditing(
      route.projectList
        ? {
            ...item,
            description: "",
            reference: "",
            archived: false,
            status: "active",
          }
        : {
            ...item,
            projectId: project?.id ?? null,
            due: tab === "Today" ? today : "",
            status: "open",
          }
    );
  }

  function saved(record: Task | Project) {
    setEditing(undefined);
    setNotice(`Saved “${record.title}”.`);
    if (
      "due" in record &&
      route.taskList &&
      record.status !== filter &&
      !editing?.revision
    )
      setFilter("all");
    void refresh();
  }

  function rows(items: Task[], empty: string) {
    if (!items.length) return <p className="empty">{empty}</p>;
    return items.map((task) => {
      const parent = projects.find((p) => p.id === task.projectId);
      return (
        <button className="task" key={task.id} onClick={() => setEditing(task)}>
          {task.status === "completed" ? <Check /> : <Circle />}
          <span>
            {task.title}
            <small>
              {parent?.title ?? "Unassigned"}
              {parent?.archived && " (archived)"} ·{" "}
              {task.status === "open" ? task.due || "No date" : task.status}
            </small>
          </span>
          <ChevronRight />
        </button>
      );
    });
  }

  return (
    <>
      <header>
        <div className="bar">
          <a className="brand" href="#chat">
            <span>π</span>Pi Agent
          </a>
          <nav aria-label="Main">
            {(
              [
                ["Chat", "#chat", MessageCircle],
                ["Today", "#today", CalendarDays],
                ["Workspace", "#workspace", Layers],
                ["More", "#more", Ellipsis],
              ] as const
            ).map(([name, href, Icon]) => (
              <a
                key={name}
                href={href}
                aria-current={tab === name ? "page" : undefined}
              >
                <Icon />
                {name}
              </a>
            ))}
          </nav>
          <button className="refresh" disabled={loading} onClick={refresh}>
            <RefreshCw /> {loading ? "Refreshing" : "Refresh"}
          </button>
        </div>
      </header>
      <main className={tab === "Chat" ? "chat-page" : undefined}>
        {error && (
          <div role="alert">
            {error} {data && "Showing the last loaded data."}{" "}
            {error.startsWith("Could") ? (
              <button onClick={refresh}>Retry</button>
            ) : (
              <a href="/">Reload</a>
            )}
          </div>
        )}
        {!data && loading && <p role="status">Loading your workspace…</p>}
        {data && (tab === "Today" || tab === "Chat") && (
          <Scores denied={denied} refreshId={refreshId} />
        )}
        {data && (
          <Chat
            visible={tab === "Chat"}
            activity={route.activity}
            refreshId={refreshId}
            denied={denied}
          />
        )}
        {data && route.morePage === "#memory" && (
          <MemoryPage refreshId={refreshId} denied={denied} />
        )}
        {data && route.morePage === "#schedules" && (
          <ScheduleBoard
            manager
            today={today}
            refreshId={refreshId}
            denied={denied}
          />
        )}
        {data && route.morePage === "#metrics" && (
          <Metrics
            workspace={data}
            today={today}
            refreshId={refreshId}
            denied={denied}
          />
        )}
        {!accessDenied &&
          (route.morePage === "#metrics" ||
            (tab === "More" && !route.morePage && !data && error)) && (
            <HealthPanel refreshId={refreshId} denied={denied} />
          )}
        {data && tab !== "Chat" && !route.morePage && (
          <>
            <div className="heading">
              <div>
                {project ? (
                  <a className="back" href="#projects">
                    ‹ All projects
                  </a>
                ) : (
                  <small>
                    {new Date(today + "T12:00").toLocaleDateString("en-US", {
                      weekday: "long",
                      month: "long",
                      day: "numeric",
                    })}
                  </small>
                )}
                <h1>{title}</h1>
              </div>
              {tab !== "More" && (
                <button className="primary" onClick={create}>
                  <Plus />
                  {route.projectList ? "New project" : "New task"}
                </button>
              )}
            </div>
            {notice && <p role="status">{notice}</p>}
            {tab === "Today" && (
              <DraftQueue refreshId={refreshId} denied={denied} />
            )}
            {editing && (
              <Editor
                initial={editing}
                projects={projects}
                close={() => setEditing(undefined)}
                saved={saved}
                denied={denied}
                refresh={refresh}
              />
            )}
            {tab === "More" ? (
              <>
                <a href="#schedules" className="panel memory-link">
                  <span>
                    Schedules
                    <small>Reminders, daily briefs and delivery history</small>
                  </span>
                  <ChevronRight />
                </a>
                <a href="#memory" className="panel memory-link">
                  <span>
                    Memory<small>Manage your saved preferences</small>
                  </span>
                  <ChevronRight />
                </a>
                <a href="#metrics" className="panel memory-link">
                  <span>
                    Metrics
                    <small>Work progress, jobs, AI usage and API health</small>
                  </span>
                  <ChevronRight />
                </a>
                <section className="panel">
                  <h2>Appearance</h2>
                  <p>Choose how Pi looks on this device.</p>
                  <div className="buttons">
                    {(
                      [
                        ["System", Monitor],
                        ["Light", Sun],
                        ["Dark", Moon],
                      ] as const
                    ).map(([name, Icon]) => (
                      <button
                        key={name}
                        aria-pressed={theme === name}
                        onClick={() => setTheme(name)}
                      >
                        <Icon />
                        {name}
                      </button>
                    ))}
                  </div>
                  <a href="/cdn-cgi/access/logout">
                    <LogOut />
                    Sign out
                  </a>
                </section>
              </>
            ) : tab === "Today" ? (
              <WorkspaceLayout
                mobileSecondary="stack"
                secondary={
                  <div className="panel daily-progress">
                    <h2>Daily progress</h2>
                    <strong>
                      {completed.length} of {total} done
                    </strong>
                    <progress
                      value={completed.length}
                      max={total || 1}
                      aria-label="Daily progress"
                    />
                    <p>{due.length} remaining</p>
                    <a href="#workspace">
                      All tasks <ChevronRight />
                    </a>
                  </div>
                }
              >
                <ScheduleBoard
                  manager={false}
                  today={today}
                  refreshId={refreshId}
                  denied={denied}
                />
                {due.some((t) => t.due < today) && (
                  <section className="late">
                    <h2>Overdue</h2>
                    {rows(
                      due.filter((t) => t.due < today),
                      ""
                    )}
                  </section>
                )}
                <section>
                  <h2>Due today</h2>
                  {rows(
                    due.filter((t) => t.due === today),
                    "Nothing due today."
                  )}
                </section>
                {completed.length > 0 && (
                  <details>
                    <summary>Completed today · {completed.length}</summary>
                    {rows(completed, "")}
                  </details>
                )}
              </WorkspaceLayout>
            ) : project ? (
              <>
                <div className="panel">
                  <button className="edit" onClick={() => setEditing(project)}>
                    <Pencil />
                    Edit project
                  </button>
                  <small>
                    {project.status}
                    {project.archived && " · Archived"}
                  </small>
                  <p>{project.description}</p>
                  {project.reference && (
                    <a
                      href={project.reference}
                      target="_blank"
                      rel="noopener noreferrer"
                    >
                      Open reference <ExternalLink />
                    </a>
                  )}
                </div>
                <section>
                  <h2>Project tasks</h2>
                  {rows(
                    tasks.filter((t) => t.projectId === project.id),
                    "No tasks in this project yet."
                  )}
                </section>
              </>
            ) : route.projectId !== undefined ? (
              <a href="#projects">Project not found. View all projects</a>
            ) : (
              <>
                <div className="tabs">
                  <a
                    href="#workspace"
                    aria-current={!showProjects ? "page" : undefined}
                  >
                    <ListChecks />
                    Tasks
                  </a>
                  <a
                    href="#projects"
                    aria-current={showProjects ? "page" : undefined}
                  >
                    <FolderClosed />
                    Projects
                  </a>
                </div>
                {showProjects ? (
                  <div className="projects">
                    {projects.length === 0 && (
                      <p className="empty">No projects yet.</p>
                    )}
                    {projects.map((p) => (
                      <a className="panel" key={p.id} href={"#project/" + p.id}>
                        <span>
                          {p.title}
                          <small>
                            {p.archived ? "Archived" : p.status} ·{" "}
                            {countOpenTasks(tasks, p.id)} open
                          </small>
                        </span>
                        <ChevronRight />
                      </a>
                    ))}
                  </div>
                ) : (
                  <>
                    <div className="buttons">
                      {filters.map(([value, label]) => (
                        <button
                          key={value}
                          aria-pressed={filter === value}
                          onClick={() => setFilter(value)}
                        >
                          {label}
                        </button>
                      ))}
                    </div>
                    {rows(
                      tasks.filter(
                        (t) => filter === "all" || t.status === filter
                      ),
                      "No tasks in this view."
                    )}
                  </>
                )}
              </>
            )}
          </>
        )}
      </main>
    </>
  );
}

createRoot(document.getElementById("root")!).render(<App />);
