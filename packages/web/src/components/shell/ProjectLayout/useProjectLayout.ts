import type { Agent, Project } from '@awm/shared';
import { useOutletContext } from 'react-router';
import type { ProjectTab } from '@/lib/nav';

/** What every project tab page gets from `useProjectLayout()`. */
export interface ProjectOutletContext {
  project: Project;
  /** The project's agents (`useProjectAgents`); empty while loading. */
  agents: Agent[];
  /** The tab the current route belongs to. */
  tab: ProjectTab | null;
  /** Opens the "New task" modal owned by the layout (the header button and the `n` hotkey). */
  openNewTask: () => void;
}

/** The layout's context, for pages rendered inside `ProjectLayout`. */
export function useProjectLayout(): ProjectOutletContext {
  return useOutletContext<ProjectOutletContext>();
}
