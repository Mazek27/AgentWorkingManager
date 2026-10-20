import type { Activity } from '@awm/shared';
import { useInfiniteQuery } from '@tanstack/react-query';
import { apiFetch } from '@/api/client';
import { keys } from '@/api/keys';
import { ACTIVITY_PAGE, activityPageQuery, nextActivityCursor } from '@/lib/activity/activityFeed';

/**
 * The project's activity feed, newest first, `ACTIVITY_PAGE` entries per page (`GET /api/projects/:id/activity`,
 * `before` = id of the last entry loaded). Lives under the `keys.activity(projectId)` prefix that `activity.added`
 * invalidates (a refetch reloads the loaded pages).
 */
export function useProjectActivity(projectId: string) {
  return useInfiniteQuery({
    queryKey: [...keys.activity(projectId), 'pages'] as const,
    initialPageParam: undefined as string | undefined,
    queryFn: ({ pageParam }) =>
      apiFetch<Activity[]>(`/api/projects/${encodeURIComponent(projectId)}/activity${activityPageQuery(pageParam)}`),
    getNextPageParam: (last) => nextActivityCursor(last),
  });
}

/**
 * Activity of one task, newest first, paged like the project feed (`GET /api/tasks/:id/activity`; a task in the
 * trash needs `includeDeleted`). Child of `keys.taskActivityOf(id)`, which `activity.added` with the task refetches.
 */
export function useTaskActivity(taskId: string, includeDeleted = false) {
  return useInfiniteQuery({
    queryKey: keys.taskActivity(taskId, includeDeleted),
    initialPageParam: undefined as string | undefined,
    queryFn: ({ pageParam }) =>
      apiFetch<Activity[]>(
        `/api/tasks/${encodeURIComponent(taskId)}/activity${activityPageQuery(pageParam, ACTIVITY_PAGE, includeDeleted ? '&includeDeleted=true' : '')}`,
      ),
    getNextPageParam: (last) => nextActivityCursor(last),
  });
}
