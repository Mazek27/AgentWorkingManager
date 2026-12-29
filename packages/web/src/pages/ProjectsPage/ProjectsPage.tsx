import type { Agent } from '@awm/shared';
import { useMemo } from 'react';
import { useAgents, useOverview, useProjects } from '@/api/queries';
import { EmptyState } from '@/components/common/EmptyState';
import { Loading } from '@/components/common/Loading';
import { PageHeader } from '@/components/common/PageHeader';
import { NewProjectCard } from '@/components/projects/NewProjectCard';
import { NewProjectForm } from '@/components/projects/NewProjectForm';
import { ProjectCard } from '@/components/projects/ProjectCard';
import { Button } from '@/components/ui/Button';
import { Dialog, DialogContent } from '@/components/ui/Dialog';
import { useFavoriteProjects } from '@/hooks/useFavoriteProjects';
import { useSearchParamState } from '@/hooks/useSearchParamState';
import { useTick } from '@/hooks/useTick';
import { groupByProject } from '@/lib/agents/agents';
import { inboxCount, liveCount } from '@/lib/nav/nav';
import { favoritesFirst } from '@/lib/projects/favorites';
import { orphanedByProject, projectsSubline } from '@/lib/projects/projects';

const NO_AGENTS: Agent[] = [];

/**
 * `/` (spec 3.2): header with the `N projects · N agents live · N questions waiting` subline, the project card
 * grid (`minmax(340px, 1fr)`, favorites first) closed by the dashed "New project" card. `?new=1` (used by the sidebar) opens the
 * New-project modal.
 */
export function ProjectsPage() {
  const { data, isPending, error } = useProjects();
  const agentsQuery = useAgents();
  const overview = useOverview();
  const now = useTick();
  const [favorites, toggleFavorite] = useFavoriteProjects();
  // `?new=1` (the sidebar's "+ New project") opens the form; closing it drops the param.
  const [newParam, setNewParam] = useSearchParamState('new', (raw) => (raw === '1' ? '1' : ''), { default: '' });
  const open = newParam === '1';
  const setOpen = (next: boolean) => setNewParam(next ? '1' : '');
  const agents = agentsQuery.data ?? NO_AGENTS;
  const agentsByProject = useMemo(() => groupByProject(agents), [agents]);
  const orphaned = useMemo(() => orphanedByProject(overview.data?.tasks ?? []), [overview.data]);
  const subline = projectsSubline({
    projects: data?.length ?? 0,
    agentsLive: liveCount(agents, now),
    waiting: inboxCount(data ?? []),
  });

  return (
    <div className="flex flex-col gap-5">
      <PageHeader
        title="Projects"
        subtitle={data ? subline : undefined}
        actions={
          <Button variant="primary" size="compact" onClick={() => setOpen(true)}>
            New project
          </Button>
        }
      />

      {isPending && <Loading />}
      {error && <EmptyState title="Could not load projects" description={error.message} />}
      {data && data.length === 0 && (
        <EmptyState
          title="No projects yet"
          description="Create one here, or let an agent register itself via the MCP server."
        >
          <Button variant="primary" size="compact" onClick={() => setOpen(true)}>
            New project
          </Button>
        </EmptyState>
      )}
      {data && data.length > 0 && (
        <div className="grid grid-cols-[repeat(auto-fit,minmax(min(340px,100%),1fr))] gap-3.5">
          {favoritesFirst(data, favorites).map((p) => (
            <ProjectCard
              key={p.id}
              project={p}
              agents={agentsByProject.get(p.id) ?? []}
              now={now}
              orphaned={orphaned.get(p.id) ?? 0}
              favorite={favorites.includes(p.id)}
              onToggleFavorite={() => toggleFavorite(p.id)}
            />
          ))}
          <NewProjectCard onClick={() => setOpen(true)} />
        </div>
      )}

      <Dialog open={open} onOpenChange={setOpen}>
        <DialogContent title="New project">
          <NewProjectForm onDone={() => setOpen(false)} />
        </DialogContent>
      </Dialog>
    </div>
  );
}
