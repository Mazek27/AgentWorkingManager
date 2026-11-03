import type { ProjectChanges } from '@awm/shared';
import { useQueries } from '@tanstack/react-query';
import { apiFetch } from '@/api/client';
import { keys } from '@/api/keys';
import { SHORT_STALE_MS } from '@/api/staleTime';

/** What changed in each project since `since` (CONTRACT "Change summary"); `since` is fixed while the page is open. */
export function useProjectChanges(projectIds: readonly string[], since: string | null) {
  return useQueries({
    queries: projectIds.map((id) => ({
      queryKey: keys.changes(id, since ?? ''),
      queryFn: () =>
        apiFetch<ProjectChanges>(
          `/api/projects/${encodeURIComponent(id)}/changes?since=${encodeURIComponent(since ?? '')}`,
        ),
      enabled: since !== null,
      staleTime: SHORT_STALE_MS,
    })),
  });
}
