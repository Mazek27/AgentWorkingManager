import type { BoardGrouping } from '@awm/shared';
import { useCallback, useState } from 'react';
import { readBoardGroup, writeBoardGroup } from '@/lib/tasks/boardGroupPref';

/** The Board grouping last chosen in this browser for a project (`localStorage`, kept in state too when storage is blocked). */
export function useBoardGroupPref(projectId: string): {
  saved: BoardGrouping | null;
  save: (group: BoardGrouping) => void;
} {
  const [state, setState] = useState(() => ({ projectId, saved: readBoardGroup(projectId) }));
  const saved = state.projectId === projectId ? state.saved : readBoardGroup(projectId);
  const save = useCallback(
    (group: BoardGrouping) => {
      writeBoardGroup(projectId, group);
      setState({ projectId, saved: group });
    },
    [projectId],
  );
  return { saved, save };
}
