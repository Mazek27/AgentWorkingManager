import { useCallback, useState } from 'react';
import type { SearchMode } from '@awm/shared';
import { readSearchMode, writeSearchMode } from '@/lib/nav/searchModePref';

/** The palette's search mode for this viewer (`localStorage`, kept in state too when storage is blocked). */
export function useSearchModePref(): [SearchMode, (mode: SearchMode) => void] {
  const [mode, setMode] = useState<SearchMode>(() => readSearchMode());
  const save = useCallback((next: SearchMode) => {
    writeSearchMode(next);
    setMode(next);
  }, []);
  return [mode, save];
}
