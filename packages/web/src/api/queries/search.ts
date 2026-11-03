import type { SearchKind, SearchMode, SearchResult } from '@awm/shared';
import { keepPreviousData, useQuery } from '@tanstack/react-query';
import { apiFetch } from '@/api/client';
import { keys } from '@/api/keys';
import { SHORT_STALE_MS } from '@/api/staleTime';
import { searchUrl } from '@/lib/nav/search';
import { recommendUrl } from '@/lib/recommend/recommend';

/**
 * Search across projects (CONTRACT "Search") for the command palette. Off for a blank `q`; the previous results stay
 * while the next query loads, so the list does not flash empty between keystrokes. `mode` `fts` = keyword, `hybrid` =
 * keyword and semantic; no `kinds` = every kind.
 */
export function useSearch(
  q: string,
  { mode = 'fts', kinds = [] }: { mode?: SearchMode; kinds?: readonly SearchKind[] } = {},
) {
  const query = q.trim();
  return useQuery({
    queryKey: keys.search(query, mode, kinds),
    queryFn: () => apiFetch<SearchResult>(searchUrl(query, mode, kinds)),
    enabled: query.length > 0,
    staleTime: SHORT_STALE_MS,
    placeholderData: keepPreviousData,
  });
}

/**
 * Similar tasks for the New task form: hybrid search over the project tasks. `q` is the already debounced title
 * (null = off); React Query passes its abort signal, so a superseded request is cancelled.
 */
export function useSimilarTasks(projectId: string, q: string | null) {
  return useQuery({
    queryKey: [...keys.searches(), 'similar', projectId, q] as const,
    queryFn: ({ signal }) => apiFetch<SearchResult>(recommendUrl(q ?? '', projectId), { signal }),
    enabled: q !== null && q.trim().length > 0,
    staleTime: SHORT_STALE_MS,
  });
}
