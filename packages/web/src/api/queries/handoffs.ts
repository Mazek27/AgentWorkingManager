import type { TaskHandoffHistory } from '@awm/shared';
import { useQuery } from '@tanstack/react-query';
import { apiFetch } from '@/api/client';
import { keys } from '@/api/keys';

/** The task's handoff history, oldest first (`GET /api/tasks/:id/handoffs`); refreshed on `task.changed`. */
export function useTaskHandoffs(taskId: string) {
  return useQuery({
    queryKey: keys.taskHandoffs(taskId),
    enabled: taskId !== '',
    queryFn: () => apiFetch<TaskHandoffHistory>(`/api/tasks/${encodeURIComponent(taskId)}/handoffs`),
  });
}
