import type { SearchKind, SearchMode, SearchResult } from '@awm/shared';
import { keepPreviousData, useQuery } from '@tanstack/react-query';
import { apiFetch } from '@/api/client';
import { keys } from '@/api/keys';
import { SHORT_STALE_MS } from '@/api/staleTime';
import { searchUrl } from '@/lib/nav/search';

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
