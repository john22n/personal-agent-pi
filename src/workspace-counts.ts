import type { Task } from './workspace.ts';

export function countOpenTasks(tasks: readonly Task[], projectId: string) {
  return tasks.filter(task => task.projectId === projectId && task.status === 'open').length;
}
