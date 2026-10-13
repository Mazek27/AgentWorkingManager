import { useCallback, useSyncExternalStore } from 'react';

/** True while the media `query` matches (live); false on the server, without `window` / `matchMedia`, and in tests. */
export function useMediaQuery(query: string): boolean {
  const subscribe = useCallback(
    (onChange: () => void): (() => void) => {
      const mql = typeof window !== 'undefined' ? window.matchMedia?.(query) : undefined;
      mql?.addEventListener('change', onChange);
      return () => mql?.removeEventListener('change', onChange);
    },
    [query],
  );
  const snapshot = useCallback(
    (): boolean => (typeof window !== 'undefined' ? (window.matchMedia?.(query).matches ?? false) : false),
    [query],
  );
  return useSyncExternalStore(subscribe, snapshot, () => false);
}
