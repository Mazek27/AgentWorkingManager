import { useMemo, useState } from 'react';
import { Link, Outlet, useLocation, useParams } from 'react-router';
import { useProject, useProjectAgents, useViews } from '@/api/queries';
import { useHotkeys } from '@/hooks/useHotkeys';
import { ViewPicker } from '@/components/views/ViewPicker';
import { useDefaultViewRedirect } from './useDefaultViewRedirect';
import { activeProjectTab, type ProjectTab } from '@/lib/nav';
import { useDisclosure } from '@/hooks/useDisclosure';
import { EmptyState } from '@/components/common/EmptyState';
import { Loading } from '@/components/common/Loading';
import { Button } from '@/components/ui/Button';
import { Dialog, DialogContent } from '@/components/ui/Dialog';
import { NewTaskForm } from '@/components/tasks/NewTaskForm';
import { ProjectHeader } from '@/components/shell/ProjectHeader';
import { ProjectTabs } from '@/components/shell/ProjectTabs';
import { TabBarSlotContext } from '@/components/shell/TabBarSlot';
import { type ProjectOutletContext } from './useProjectLayout';

/** Header and List show the presence group + "New task". */
const ACTION_TABS: ReadonlySet<ProjectTab> = new Set<ProjectTab>(['board', 'list']);

/**
 * `/projects/:projectId/*`: project header + tab bar + the routed tab page. Loads the project and its agents
 * once for every tab and owns the "New task" modal.
 */
export function ProjectLayout() {
  const { projectId = '' } = useParams();
  const { pathname, search } = useLocation();
  const project = useProject(projectId);
  const agents = useProjectAgents(projectId);
  const tab = activeProjectTab(pathname);
  const newTask = useDisclosure();
  const [slotEl, setSlotEl] = useState<HTMLDivElement | null>(null);
  const openNewTask = newTask.onOpen;
  // Saved views: `v` opens the picker on every project tab; the default view opens when entering the project.
  const views = useViews(projectId);
  const picker = useDisclosure();
  const openPicker = picker.onOpen;
  useHotkeys({ v: () => (tab === null ? false : openPicker()) });
  useDefaultViewRedirect(projectId, views.data, { tab, search });

  const agentList = useMemo(() => agents.data ?? [], [agents.data]);
  const ctx = useMemo<ProjectOutletContext | null>(
    () => (project.data ? { project: project.data, agents: agentList, tab, openNewTask } : null),
    [project.data, agentList, tab, openNewTask],
  );

  if (project.isPending) return <Loading />;
  if (project.error || !ctx) {
    return (
      <EmptyState title="Could not load project" description={project.error?.message}>
        <Button asChild>
          <Link to="/">Back to projects</Link>
        </Button>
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
      <ViewPicker projectId={projectId} {...picker.dialogProps} />
      <Dialog {...newTask.dialogProps}>
        <DialogContent title="New task">
          <NewTaskForm projectId={projectId} onDone={newTask.onClose} />
        </DialogContent>
      </Dialog>
    </div>
  );
}
