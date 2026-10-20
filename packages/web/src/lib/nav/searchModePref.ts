import { type SearchMode, SearchModeSchema } from '@awm/shared';

/** The slice of `Storage` the preference needs (so tests can pass a fake or a throwing one). */
export type SearchModeStorage = Pick<Storage, 'getItem' | 'setItem'>;

export const SEARCH_MODE_KEY = 'awm.searchMode';

/** The search mode last chosen in this browser; `fts` when nothing valid is stored or storage fails. */
export function readSearchMode(storage?: SearchModeStorage): SearchMode {
  try {
    const parsed = SearchModeSchema.safeParse((storage ?? localStorage).getItem(SEARCH_MODE_KEY));
    return parsed.success ? parsed.data : 'fts';
  } catch {
    return 'fts';
  }
}

/** Remembers the mode; returns false when storage failed. */
export function writeSearchMode(mode: SearchMode, storage?: SearchModeStorage): boolean {
  try {
    (storage ?? localStorage).setItem(SEARCH_MODE_KEY, mode);
    return true;
  } catch {
    return false;
  }
}
