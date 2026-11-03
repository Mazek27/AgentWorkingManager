import type { TaskTrace } from '@awm/shared';
import { useQuery } from '@tanstack/react-query';
import { apiFetch } from '@/api/client';
import { keys } from '@/api/keys';

/** The task's steps and child tasks on a time axis (`GET /api/tasks/:id/trace`, CONTRACT "Task trace"); refreshed with the task. */
export function useTaskTrace(taskId: string) {
  return useQuery({
    queryKey: keys.taskTrace(taskId),
    queryFn: () => apiFetch<TaskTrace>(`/api/tasks/${encodeURIComponent(taskId)}/trace`),
  });
}
