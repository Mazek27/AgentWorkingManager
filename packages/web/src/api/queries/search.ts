import { keepPreviousData, useQuery } from '@tanstack/react-query';
import type { SearchResult } from '@awm/shared';
import { apiFetch } from '@/api/client';
import { keys } from '@/api/keys';
import { SHORT_STALE_MS } from '@/api/staleTime';

/**
 * Full-text search across projects (CONTRACT "Search") for the command palette. Off for a blank `q`; the previous
 * results stay while the next query loads, so the list does not flash empty between keystrokes.
 */
export function useSearch(q: string) {
  const query = q.trim();
  return useQuery({
    queryKey: keys.search(query),
    queryFn: () => apiFetch<SearchResult>(`/api/search?q=${encodeURIComponent(query)}`),
    enabled: query.length > 0,
    staleTime: SHORT_STALE_MS,
    placeholderData: keepPreviousData,
  });
}
