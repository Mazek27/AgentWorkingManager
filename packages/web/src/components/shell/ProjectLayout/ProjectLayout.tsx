import { useEffect, useMemo, useState } from 'react';
import { Link, Outlet, useLocation, useNavigate, useParams } from 'react-router';
import { useOverview, useProject, useProjectAgents, useTaskIndex, useViews } from '@/api/queries';
import { EmptyState } from '@/components/common/EmptyState';
import { Loading } from '@/components/common/Loading';
import { LeasePanel } from '@/components/leases/LeasePanel';
import { OwnerAwayBanner } from '@/components/projects/OwnerAwayBanner';
import { ProjectHeader } from '@/components/shell/ProjectHeader';
import { ProjectTabs } from '@/components/shell/ProjectTabs';
import { TabBarInlineSlotContext, TabBarSlotContext } from '@/components/shell/TabBarSlot';
import { NewTaskForm } from '@/components/tasks/NewTaskForm';
import { Button } from '@/components/ui/Button';
import { Dialog, DialogContent } from '@/components/ui/Dialog';
import { useDisclosure } from '@/hooks/useDisclosure';
import { subscribeLiveEvents } from '@/hooks/useLiveUpdates';
import { activeProjectTab, type ProjectTab } from '@/lib/nav/nav';
import { useDefaultViewRedirect } from './useDefaultViewRedirect';
import type { ProjectOutletContext } from './useProjectLayout';

/** Header and List show the presence group + "New task". */
/** Tabs whose page (or header pill) reads `useProjectLayout().agents`. */
const AGENT_TABS: ReadonlySet<ProjectTab> = new Set<ProjectTab>(['board', 'list', 'notes']);
const ACTION_TABS: ReadonlySet<ProjectTab> = new Set<ProjectTab>(['board', 'list']);

/**
 * `/projects/:projectId/*`: project header + tab bar + the routed tab page. Loads the project and its agents
 * once for every tab and owns the "New task" modal.
 */
export function ProjectLayout() {
  const { projectId = '' } = useParams();
  const { pathname, search } = useLocation();
  const project = useProject(projectId);
  const tab = activeProjectTab(pathname);
  // Only Board, List and Notes (and the header pill on Board / List) read the agents.
  const agents = useProjectAgents(projectId, tab !== null && AGENT_TABS.has(tab));
  const newTask = useDisclosure();
  const [slotEl, setSlotEl] = useState<HTMLDivElement | null>(null);
  const [inlineSlotEl, setInlineSlotEl] = useState<HTMLDivElement | null>(null);
  // Saved views: the default view opens when entering the project.
  const views = useViews(projectId);
  useDefaultViewRedirect(projectId, views.data, { tab, search });

  // Deleted (here or elsewhere) while open: leave the page.
  const navigate = useNavigate();
  useEffect(
    () =>
      subscribeLiveEvents((ev) => {
        if (ev.type === 'project.deleted' && ev.projectId === projectId) void navigate('/');
      }),
    [projectId, navigate],
  );

  // Tab counters: orphaned tasks (Board) and at-risk milestones (Milestones) of this project.
  const orphanedCount = useTaskIndex(projectId, false).data?.counts.orphaned ?? 0;
  const atRiskMilestones = useOverview().data?.atRiskMilestones.filter((m) => m.projectId === projectId).length ?? 0;

  const agentList = useMemo(() => agents.data ?? [], [agents.data]);
  const ctx = useMemo<ProjectOutletContext | null>(
    () => (project.data ? { project: project.data, agents: agentList, tab } : null),
    [project.data, agentList, tab],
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
    <div className="flex flex-col gap-5">
      <ProjectHeader
        project={ctx.project}
        agents={agentList}
        showActions={tab !== null && ACTION_TABS.has(tab)}
        onNewTask={newTask.onOpen}
      />
      <ProjectTabs
        projectId={projectId}
        active={tab}
        slotRef={setSlotEl}
        inlineSlotRef={setInlineSlotEl}
        orphanedCount={orphanedCount}
        atRiskMilestones={atRiskMilestones}
      />
      <OwnerAwayBanner project={ctx.project} />
      <LeasePanel projectId={projectId} />
      <TabBarSlotContext.Provider value={slotEl}>
        <TabBarInlineSlotContext.Provider value={inlineSlotEl}>
          <Outlet context={ctx} />
        </TabBarInlineSlotContext.Provider>
      </TabBarSlotContext.Provider>
      <Dialog {...newTask.dialogProps}>
        <DialogContent title="New task">
          <NewTaskForm projectId={projectId} onDone={newTask.onClose} />
        </DialogContent>
      </Dialog>
    </div>
  );
}
