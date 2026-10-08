import { useCallback, useState } from 'react';

export type ProjectView = 'list' | 'board';

const storageKey = (projectId: string) => `awm.view.${projectId}`;

function readView(projectId: string): ProjectView {
  try {
    return localStorage.getItem(storageKey(projectId)) === 'board' ? 'board' : 'list';
  } catch {
    return 'list';
  }
}

/**
 * List / Board choice of a project page, remembered per project in localStorage (`awm.view.<projectId>`, default
 * `list`). Without storage (blocked, private mode) the choice still holds for the session.
 */
export function useProjectView(projectId: string): [ProjectView, (view: ProjectView) => void] {
  const [chosen, setChosen] = useState<Record<string, ProjectView>>({});
  const view = chosen[projectId] ?? readView(projectId);
  const setView = useCallback(
    (next: ProjectView) => {
      setChosen((prev) => ({ ...prev, [projectId]: next }));
      try {
        localStorage.setItem(storageKey(projectId), next);
      } catch {
        // storage unavailable: the in-memory choice above still applies
      }
    },
    [projectId],
  );
  return [view, setView];
}
