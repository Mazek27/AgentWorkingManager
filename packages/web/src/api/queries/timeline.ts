import type { Timeline } from '@awm/shared';
import { keepPreviousData, useQuery } from '@tanstack/react-query';
import { apiFetch, jsonBody } from '@/api/client';
import { keys } from '@/api/keys';
import { DERIVED_STALE_MS } from '@/api/staleTime';
import { type TimelineRange, timelineSearch } from '@/lib/activity/timeline';

/**
 * Session timeline (`GET /api/projects/:id/timeline`) for a range ending now; `from` is computed at fetch time
 * and a 60 s staleTime refetches it on mount / focus; there is no polling (activity events invalidate it).
 */
export function useTimeline(projectId: string, range: TimelineRange) {
  return useQuery({
    queryKey: keys.timelineFor(projectId, range),
    queryFn: () =>
      apiFetch<Timeline>(`/api/projects/${encodeURIComponent(projectId)}/timeline${timelineSearch(range)}`),
    staleTime: DERIVED_STALE_MS,
    placeholderData: keepPreviousData,
  });
}
