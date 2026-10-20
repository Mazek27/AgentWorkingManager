import type { Overview, OverviewSummary } from '@awm/shared';
import { useQuery } from '@tanstack/react-query';
import { apiFetch, jsonBody } from '@/api/client';
import { keys } from '@/api/keys';

/** Cross-project overview: live agents and open-question / blocked / in-progress tasks (invalidated by live events). */
export function useOverview() {
  return useQuery({
    queryKey: keys.overview(),
    queryFn: () => apiFetch<Overview>('/api/overview'),
  });
}

/** Slim overview for Inbox / Agents (`?view=summary`: no throughput, trimmed tasks). Child of the overview key, so its invalidations cover it. */
export function useOverviewSummary() {
  return useQuery({
    queryKey: keys.overviewSummary(),
    queryFn: () => apiFetch<OverviewSummary>('/api/overview?view=summary'),
  });
}
