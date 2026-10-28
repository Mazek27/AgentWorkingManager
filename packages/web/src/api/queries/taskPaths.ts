import type { PathReservation } from '@awm/shared';
import { useQuery } from '@tanstack/react-query';
import { apiFetch } from '@/api/client';
import { keys } from '@/api/keys';

/** The task's advisory path reservations (`GET /api/tasks/:id/paths`); refreshed on `task.changed` (child of task(id)). */
export function useTaskPaths(taskId: string) {
  return useQuery({
    queryKey: keys.taskPaths(taskId),
    queryFn: () => apiFetch<PathReservation[]>(`/api/tasks/${encodeURIComponent(taskId)}/paths`),
  });
}
