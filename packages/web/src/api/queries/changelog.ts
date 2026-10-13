import { keepPreviousData, useQuery } from '@tanstack/react-query';
import { apiFetchText } from '@/api/client';
import { keys } from '@/api/keys';
import { SHORT_STALE_MS } from '@/api/staleTime';
import { changelogSearch, type ChangelogParams } from '@/lib/activity/changelog';

/** Markdown changelog preview (`GET /api/projects/:id/export?format=md`); fetched only while the Export modal is open. */
export function useChangelogMarkdown(projectId: string, params: ChangelogParams, enabled: boolean) {
  const search = changelogSearch(params);
  return useQuery({
    queryKey: keys.changelogFor(projectId, search),
    queryFn: () => apiFetchText(`/api/projects/${encodeURIComponent(projectId)}/export${search}`),
    enabled,
    staleTime: SHORT_STALE_MS,
    placeholderData: keepPreviousData,
  });
}
