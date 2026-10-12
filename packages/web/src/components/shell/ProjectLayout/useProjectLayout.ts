import type { Agent, Project } from '@awm/shared';
import { useOutletContext } from 'react-router';
import type { ProjectTab } from '@/lib/nav/nav';

/** What every project tab page gets from `useProjectLayout()`. */
export interface ProjectOutletContext {
  project: Project;
  /** The project's agents (`useProjectAgents`); empty while loading. */
  agents: Agent[];
  /** The tab the current route belongs to. */
  tab: ProjectTab | null;
}

/** The layout's context, for pages rendered inside `ProjectLayout`. */
export function useProjectLayout(): ProjectOutletContext {
  return useOutletContext<ProjectOutletContext>();
}
