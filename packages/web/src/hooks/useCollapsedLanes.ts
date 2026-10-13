import { useCallback, useMemo, useState } from 'react';
import type { BoardGrouping } from '@awm/shared';
import { readCollapsedLanes, writeCollapsedLanes } from '@/lib/tasks/collapsedLanes';

/** The swimlane rows collapsed in this browser for a project and grouping (`localStorage`, kept in state too when storage is blocked). */
export function useCollapsedLanes(
  projectId: string,
  group: BoardGrouping,
): { collapsed: Set<string>; toggle: (key: string) => void } {
  const scope = `${projectId}\n${group}`;
  const [state, setState] = useState(() => ({ scope, keys: readCollapsedLanes(projectId, group) }));
  const keys = state.scope === scope ? state.keys : readCollapsedLanes(projectId, group);
  const collapsed = useMemo(() => new Set(keys), [keys]);
  const toggle = useCallback(
    (key: string) => {
      setState((cur) => {
        const base = cur.scope === scope ? cur.keys : readCollapsedLanes(projectId, group);
        const next = base.includes(key) ? base.filter((k) => k !== key) : [...base, key];
        writeCollapsedLanes(projectId, group, next);
        return { scope, keys: next };
      });
    },
    [projectId, group, scope],
  );
  return { collapsed, toggle };
}
