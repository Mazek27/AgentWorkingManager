import type { TaskWatchers } from '@awm/shared';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { apiFetch } from '@/api/client';
import { keys } from '@/api/keys';

const watchPath = (taskId: string, suffix: 'watchers' | 'watch') =>
  `/api/tasks/${encodeURIComponent(taskId)}/${suffix}`;

/** Active watchers of a task and whether the signed-in user is one (`GET /api/tasks/:id/watchers`). Live via `watchers.changed`. */
export function useTaskWatchers(taskId: string) {
  return useQuery({
    queryKey: keys.taskWatchers(taskId),
    queryFn: () => apiFetch<TaskWatchers>(watchPath(taskId, 'watchers')),
  });
}

/**
 * Watch / unwatch the task as the signed-in user (`PUT` / `DELETE /api/tasks/:id/watch`). Optimistic: `watching`
 * and `count` flip at once and are rolled back when the call fails (409 for an anonymous caller).
 */
export function useToggleWatch() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ taskId, watch }: { taskId: string; watch: boolean }) =>
      apiFetch<TaskWatchers>(watchPath(taskId, 'watch'), { method: watch ? 'PUT' : 'DELETE' }),
    onMutate: async ({ taskId, watch }) => {
      const key = keys.taskWatchers(taskId);
      await qc.cancelQueries({ queryKey: key });
      const previous = qc.getQueryData<TaskWatchers>(key);
      if (previous && previous.watching !== watch) {
        qc.setQueryData<TaskWatchers>(key, {
          ...previous,
          watching: watch,
          count: Math.max(0, previous.count + (watch ? 1 : -1)),
        });
      }
      return { previous };
    },
    onError: (_err, { taskId }, ctx) => {
      if (ctx?.previous) qc.setQueryData(keys.taskWatchers(taskId), ctx.previous);
    },
    onSuccess: (data, { taskId }) => qc.setQueryData(keys.taskWatchers(taskId), data),
    onSettled: (_data, _err, { taskId }) => qc.invalidateQueries({ queryKey: keys.taskWatchers(taskId) }),
  });
}
