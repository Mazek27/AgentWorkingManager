import { keepPreviousData, useQuery } from '@tanstack/react-query';
import { METRICS_THROUGHPUT_WEEKS_DEFAULT, type ProjectMetrics } from '@awm/shared';
import { apiFetch, jsonBody } from '@/api/client';
import { keys } from '@/api/keys';
import { DERIVED_STALE_MS } from '@/api/staleTime';
import { metricsSearch, type MetricsRange } from '@/lib/projects/metrics';

/**
 * Derived project metrics (`GET /api/projects/:id/metrics`) for a window; `from` is computed at fetch time, so
 * the 60 s refetch moves the window and keeps open intervals growing. Disabled while the panel is collapsed.
 * `weeks` sizes the throughput buckets (sent only when not the default).
 */
export function useProjectMetrics(
  projectId: string,
  range: MetricsRange,
  includeSubtasks: boolean,
  enabled = true,
  weeks: number = METRICS_THROUGHPUT_WEEKS_DEFAULT,
) {
  return useQuery({
    queryKey: keys.metricsFor(projectId, range, includeSubtasks, weeks),
    queryFn: () =>
      apiFetch<ProjectMetrics>(
        `/api/projects/${encodeURIComponent(projectId)}/metrics${metricsSearch(range, includeSubtasks, Date.now(), weeks)}`,
      ),
    enabled,
    staleTime: DERIVED_STALE_MS,
    placeholderData: keepPreviousData,
  });
}
