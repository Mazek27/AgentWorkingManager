import type { FlakyTest } from '@awm/shared';
import { useQuery } from '@tanstack/react-query';
import { apiFetch } from '@/api/client';
import { keys } from '@/api/keys';
import { SHORT_STALE_MS } from '@/api/staleTime';

/** The project's flaky tests, most frequent first (`GET /api/projects/:id/flaky-tests`); `enabled` gates the request. */
export function useFlakyTests(projectId: string, enabled: boolean) {
  return useQuery({
    queryKey: keys.flakyTests(projectId),
    queryFn: () => apiFetch<FlakyTest[]>(`/api/projects/${encodeURIComponent(projectId)}/flaky-tests`),
    enabled,
    staleTime: SHORT_STALE_MS,
  });
}
