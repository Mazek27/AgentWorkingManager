import { keepPreviousData, useQuery } from '@tanstack/react-query';
import type { Activity } from '@awm/shared';
import { apiFetch, jsonBody } from '@/api/client';
import { keys } from '@/api/keys';

/**
 * The project's activity feed, newest first (`GET /api/projects/:id/activity`, `limit` max 500). `limit` is part
 * of the key (the List tab's "Earlier activity" grows it) under the `keys.activity(projectId)` prefix that
 * `activity.added` invalidates; the previous page stays on screen while a larger one loads.
 */
export function useProjectActivity(projectId: string, limit = 50) {
  return useQuery({
    queryKey: [...keys.activity(projectId), limit] as const,
    queryFn: () =>
      apiFetch<Activity[]>(`/api/projects/${encodeURIComponent(projectId)}/activity?limit=${limit}`),
    placeholderData: keepPreviousData,
  });
}
