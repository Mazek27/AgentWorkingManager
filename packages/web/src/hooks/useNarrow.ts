import { useMediaQuery } from './useMediaQuery';

/** True below the `md` breakpoint (Tailwind `md` = 768px, live); false on the server and in tests. */
export function useNarrow(): boolean {
  return useMediaQuery('(max-width: 767px)');
}
