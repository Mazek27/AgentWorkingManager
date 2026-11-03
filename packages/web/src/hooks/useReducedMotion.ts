import { useCallback, useSyncExternalStore } from 'react';
import { REDUCED_MOTION_QUERY } from '@/lib/motion';

/** True while the user prefers reduced motion (live). False on the server, in static render and without `matchMedia`. */
export function useReducedMotion(): boolean {
  const subscribe = useCallback((onChange: () => void): (() => void) => {
    try {
      const mql = typeof window !== 'undefined' ? window.matchMedia?.(REDUCED_MOTION_QUERY) : undefined;
      mql?.addEventListener('change', onChange);
      return () => mql?.removeEventListener('change', onChange);
    } catch {
      return () => {};
    }
  }, []);
  const snapshot = useCallback((): boolean => {
    try {
      return typeof window !== 'undefined' ? (window.matchMedia?.(REDUCED_MOTION_QUERY).matches ?? false) : false;
    } catch {
      return false;
    }
  }, []);
  return useSyncExternalStore(subscribe, snapshot, () => false);
}
