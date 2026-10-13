import { useSyncExternalStore } from 'react';

/** The mobile breakpoint (Tailwind `md` = 768px): below it the layout is narrow. */
const NARROW_QUERY = '(max-width: 767px)';

function subscribe(onChange: () => void): () => void {
  const mql = typeof window !== 'undefined' ? window.matchMedia?.(NARROW_QUERY) : undefined;
  mql?.addEventListener('change', onChange);
  return () => mql?.removeEventListener('change', onChange);
}

const snapshot = (): boolean => (typeof window !== 'undefined' ? (window.matchMedia?.(NARROW_QUERY).matches ?? false) : false);

/** True below the `md` breakpoint (live); false on the server and in tests. */
export function useNarrow(): boolean {
  return useSyncExternalStore(subscribe, snapshot, () => false);
}
