import type { Status } from '@awm/shared';
import { useCallback, useState } from 'react';
import { readHiddenColumns, writeHiddenColumns } from '@/lib/tasks/hiddenColumns';

/** The board columns hidden in this browser for a project (`localStorage`, kept in state too when storage is blocked). */
export function useHiddenColumns(projectId: string): {
  hidden: Status[];
  hide: (s: Status) => void;
  show: (s: Status) => void;
} {
  const [state, setState] = useState(() => ({ projectId, hidden: readHiddenColumns(projectId) }));
  const hidden = state.projectId === projectId ? state.hidden : readHiddenColumns(projectId);
  const set = useCallback(
    (next: (cur: Status[]) => Status[]) => {
      const value = next(readHiddenColumns(projectId));
      writeHiddenColumns(projectId, value);
      setState({ projectId, hidden: value });
    },
    [projectId],
  );
  return {
    hidden,
    hide: useCallback((s) => set((cur) => (cur.includes(s) ? cur : [...cur, s])), [set]),
    show: useCallback((s) => set((cur) => cur.filter((c) => c !== s)), [set]),
  };
}
