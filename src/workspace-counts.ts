import { firstReportingDay, localDay } from "./schedule-time.ts";
import type { Task, Workspace } from "./workspace.ts";

export function countOpenTasks(tasks: readonly Task[], projectId: string) {
  return tasks.filter(
    (task) => task.projectId === projectId && task.status === "open"
  ).length;
}

export function workMetrics(workspace: Workspace, today: string, zone: string) {
  const projects = { active: 0, paused: 0, completed: 0 };
  const progress = workspace.projects
    .filter((project) => !project.archived)
    .map((project) => {
      projects[project.status]++;
      const tasks = workspace.tasks.filter(
        (task) => task.projectId === project.id && task.status !== "cancelled"
      );
      return {
        project,
        completed: tasks.filter((task) => task.status === "completed").length,
        total: tasks.length,
      };
    });
  const open = workspace.tasks.filter((task) => task.status === "open");
  const weekStart = firstReportingDay(today).toString();
  let completedToday = 0;
  let completedLast7Days = 0;
  for (const task of workspace.tasks) {
    if (task.status !== "completed" || !task.completedAt) continue;
    const day = localDay(Date.parse(task.completedAt), zone);
    if (day === today) completedToday++;
    if (day >= weekStart && day <= today) completedLast7Days++;
  }
  return {
    projects,
    open: open.length,
    overdue: open.filter((task) => task.due && task.due < today).length,
    completedToday,
    completedLast7Days,
    progress,
  };
}
