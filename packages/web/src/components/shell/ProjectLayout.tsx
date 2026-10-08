import { useCallback, useMemo, useState } from 'react';
import { Link, Outlet, useLocation, useOutletContext, useParams } from 'react-router';
import type { Agent, Project } from '@awm/shared';
import { useProject, useProjectAgents } from '../../api/queries';
import { activeProjectTab, type ProjectTab } from '../../lib/nav';
import { btn } from '../../lib/ui';
import { EmptyState, Loading } from '../EmptyState';
import { Modal } from '../Modal';
import { NewTaskForm } from '../NewTaskForm';
import { ProjectHeader } from './ProjectHeader';
import { ProjectTabs } from './ProjectTabs';
import { TabBarSlotContext } from './TabBarSlot';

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

/** Header and List show the presence group + "New task". */
const ACTION_TABS: ReadonlySet<ProjectTab> = new Set<ProjectTab>(['board', 'list']);

/**
 * `/projects/:projectId/*`: project header + tab bar + the routed tab page. Loads the project and its agents
 * once for every tab and owns the "New task" modal.
 */
export function ProjectLayout() {
  const { projectId = '' } = useParams();
  const { pathname } = useLocation();
  const project = useProject(projectId);
  const agents = useProjectAgents(projectId);
  const tab = activeProjectTab(pathname);
  const [newTaskOpen, setNewTaskOpen] = useState(false);
  const [slotEl, setSlotEl] = useState<HTMLDivElement | null>(null);
  const openNewTask = useCallback(() => setNewTaskOpen(true), []);

  const agentList = useMemo(() => agents.data ?? [], [agents.data]);
  const ctx = useMemo<ProjectOutletContext | null>(
    () => (project.data ? { project: project.data, agents: agentList, tab, openNewTask } : null),
    [project.data, agentList, tab, openNewTask],
  );

  if (project.isPending) return <Loading />;
  if (project.error || !ctx) {
    return (
      <EmptyState title="Could not load project" description={project.error?.message}>
        <Link to="/" className={btn}>
          Back to projects
        </Link>
      </EmptyState>
    );
  }

  return (
    <div className="flex flex-col gap-[18px]">
      <ProjectHeader
        project={ctx.project}
        agents={agentList}
        showActions={tab !== null && ACTION_TABS.has(tab)}
        onNewTask={openNewTask}
      />
      <ProjectTabs projectId={projectId} active={tab} slotRef={setSlotEl} />
      <TabBarSlotContext.Provider value={slotEl}>
        <Outlet context={ctx} />
      </TabBarSlotContext.Provider>
      <Modal open={newTaskOpen} onClose={() => setNewTaskOpen(false)} title="New task">
        <NewTaskForm projectId={projectId} onDone={() => setNewTaskOpen(false)} />
      </Modal>
    </div>
  );
}
