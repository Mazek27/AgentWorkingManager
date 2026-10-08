import { useMemo } from 'react';
import type { Agent } from '@awm/shared';
import { useNavigate } from 'react-router';
import { EmptyState } from '@/components/common/EmptyState';
import { Loading } from '@/components/common/Loading';
import { PageHeader } from '@/components/common/PageHeader';
import { Button } from '@/components/ui/Button';
import { Dialog, DialogContent } from '@/components/ui/Dialog';
import { Tip } from '@/components/ui/Tooltip';
import { NewProjectCard } from '@/components/projects/NewProjectCard';
import { ProjectCard } from '@/components/projects/ProjectCard';
import { ShortcutsFooter } from '@/components/common/ShortcutsFooter';
import { useHotkeys } from '@/hooks/useHotkeys';
import { useListSelection } from '@/hooks/useListSelection';
import { useTick } from '@/hooks/useTick';
import { groupByProject } from '@/lib/agents';
import { inboxCount, liveCount } from '@/lib/nav';
import { projectsSubline } from '@/lib/projects';
import { PROJECTS_SHORTCUTS, isInteractiveTarget } from '@/lib/shortcuts';
import { useAgents, useProjects } from '@/api/queries';
import { useSearchParamState } from '@/hooks/useSearchParamState';
import { NewProjectForm } from '@/components/projects/NewProjectForm';

const NO_AGENTS: Agent[] = [];

/**
 * `/` (spec 3.2): header with the `N projects · N agents live · N questions waiting` subline, the project card
 * grid (`minmax(340px, 1fr)`) closed by the dashed "New project" card, and the shortcuts footer. j / k select a
 * card, Enter / o open it, n opens the New-project modal (also `?new=1`, used by the sidebar).
 */
export function ProjectsPage() {
  const { data, isPending, error } = useProjects();
  const agentsQuery = useAgents();
  const now = useTick();
  // `?new=1` (the sidebar's "+ New project") opens the form; closing it drops the param.
  const [newParam, setNewParam] = useSearchParamState('new', (raw) => (raw === '1' ? '1' : ''), { default: '' });
  const open = newParam === '1';
  const setOpen = (next: boolean) => setNewParam(next ? '1' : '');
  const navigate = useNavigate();
  // j / k walk the grid in reading order (one column for the selection helper).
  const columns = useMemo(() => [(data ?? []).map((p) => p.id)], [data]);
  const selection = useListSelection(columns, 'projects');
  const openSelected = (e: KeyboardEvent) => {
    if (e.key === 'Enter' && isInteractiveTarget(e.target)) return false;
    if (!selection.selectedId) return false;
    navigate(`/projects/${selection.selectedId}`);
  };
  useHotkeys({
    j: () => void selection.move('down'),
    k: () => void selection.move('up'),
    o: openSelected,
    Enter: openSelected,
    n: () => setOpen(true),
    Escape: () => (selection.clear() ? undefined : false),
  });

  const agents = agentsQuery.data ?? NO_AGENTS;
  const agentsByProject = useMemo(() => groupByProject(agents), [agents]);
  const subline = projectsSubline({
    projects: data?.length ?? 0,
    agentsLive: liveCount(agents, now),
    questionsWaiting: inboxCount(data ?? []),
  });

  return (
    <div className="flex flex-col gap-5">
      <PageHeader
        title="Projects"
        subtitle={data ? subline : undefined}
        actions={
          <Tip content="New project (n)">
            <Button variant="primary" onClick={() => setOpen(true)}>
              New project
            </Button>
          </Tip>
        }
      />

      {isPending && <Loading />}
      {error && <EmptyState title="Could not load projects" description={error.message} />}
      {data && data.length === 0 && (
        <EmptyState
          title="No projects yet"
          description="Create one here, or let an agent register itself via the MCP server."
        >
          <Button variant="primary" onClick={() => setOpen(true)}>
            New project
          </Button>
        </EmptyState>
      )}
      {data && data.length > 0 && (
        <div className="grid grid-cols-[repeat(auto-fit,minmax(min(340px,100%),1fr))] gap-3.5">
          {data.map((p) => (
            <ProjectCard
              key={p.id}
              project={p}
              agents={agentsByProject.get(p.id) ?? []}
              now={now}
              selected={p.id === selection.selectedId}
            />
          ))}
          <NewProjectCard onClick={() => setOpen(true)} />
        </div>
      )}
      {data && <ShortcutsFooter shortcuts={PROJECTS_SHORTCUTS} />}

      <Dialog open={open} onOpenChange={setOpen}>
        <DialogContent title="New project">
          <NewProjectForm onDone={() => setOpen(false)} />
        </DialogContent>
      </Dialog>
    </div>
  );
}
