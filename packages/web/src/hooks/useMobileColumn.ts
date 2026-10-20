import type { Status } from '@awm/shared';
import { parseColumnParam, pickMobileColumn } from '@/lib/tasks/board';
import { useSearchParamState } from './useSearchParamState';

/** The column the phone board shows, kept in `?column=` (absent = auto-picked by `pickMobileColumn`). */
export function useMobileColumn(
  statuses: Status[],
  hidden: readonly Status[],
  totals: Partial<Record<Status, number>>,
): [Status, (s: Status) => void] {
  const [param, setParam] = useSearchParamState<string>('column', (raw) => parseColumnParam(raw) ?? '', {
    default: '',
  });
  return [pickMobileColumn(statuses, hidden, param || null, totals), (s) => setParam(s)];
}
