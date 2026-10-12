import { keepPreviousData, useQuery } from '@tanstack/react-query';
import type { ProjectMetrics } from '@awm/shared';
import { apiFetch, jsonBody } from '@/api/client';
import { keys } from '@/api/keys';
import { metricsSearch, type MetricsRange } from '@/lib/projects/metrics';

/**
 * Derived project metrics (`GET /api/projects/:id/metrics`) for a window; `from` is computed at fetch time, so
 * the 60 s refetch moves the window and keeps open intervals growing. Disabled while the panel is collapsed.
 */
export function useProjectMetrics(projectId: string, range: MetricsRange, includeSubtasks: boolean, enabled = true) {
  return useQuery({
    queryKey: keys.metricsFor(projectId, range, includeSubtasks),
    queryFn: () =>
      apiFetch<ProjectMetrics>(`/api/projects/${encodeURIComponent(projectId)}/metrics${metricsSearch(range, includeSubtasks)}`),
    enabled,
    refetchInterval: 60_000,
    placeholderData: keepPreviousData,
  });
}
