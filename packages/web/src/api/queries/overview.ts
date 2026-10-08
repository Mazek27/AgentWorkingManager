import { useQuery } from '@tanstack/react-query';
import type { Overview } from '@awm/shared';
import { apiFetch, jsonBody } from '@/api/client';
import { keys } from '@/api/keys';

/** Cross-project overview: live agents and open-question / blocked / in-progress tasks (SSE-invalidated). */
export function useOverview() {
  return useQuery({
    queryKey: keys.overview(),
    queryFn: () => apiFetch<Overview>('/api/overview'),
  });
}
