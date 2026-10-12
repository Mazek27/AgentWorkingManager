import { keepPreviousData, useQuery } from '@tanstack/react-query';
import type { Timeline } from '@awm/shared';
import { apiFetch, jsonBody } from '@/api/client';
import { keys } from '@/api/keys';
import { timelineSearch, type TimelineRange } from '@/lib/activity/timeline';

/**
 * Session timeline (`GET /api/projects/:id/timeline`) for a range ending now; `from` is computed at fetch time
 * and the 60 s refetch keeps the window moving between SSE invalidations.
 */
export function useTimeline(projectId: string, range: TimelineRange) {
  return useQuery({
    queryKey: keys.timelineFor(projectId, range),
    queryFn: () => apiFetch<Timeline>(`/api/projects/${encodeURIComponent(projectId)}/timeline${timelineSearch(range)}`),
    refetchInterval: 60_000,
    placeholderData: keepPreviousData,
  });
}
