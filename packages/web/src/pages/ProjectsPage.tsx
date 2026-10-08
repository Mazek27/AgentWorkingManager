import { useCallback, useMemo, useState } from 'react';
import type { FormEvent } from 'react';
import type { Agent } from '@awm/shared';
import { useNavigate, useSearchParams } from 'react-router';
import { EmptyState, Loading } from '../components/EmptyState';
import { Modal } from '../components/Modal';
import { NewProjectCard } from '../components/projects/NewProjectCard';
import { ProjectCard } from '../components/projects/ProjectCard';
import { ShortcutsFooter } from '../components/projects/ShortcutsFooter';
import { useHotkeys } from '../hooks/useHotkeys';
import { useListSelection } from '../hooks/useListSelection';
import { useTick } from '../hooks/useTick';
import { groupByProject } from '../lib/agents';
import { inboxCount, liveCount } from '../lib/nav';
import { projectsSubline } from '../lib/projects';
import { isInteractiveTarget } from '../lib/shortcuts';
import { useAgents, useCreateProject, useProjects } from '../api/queries';
import { btn, btnPrimary, input, label } from '../lib/ui';

const NO_AGENTS: Agent[] = [];

function NewProjectForm({ onDone }: { onDone: () => void }) {
  const navigate = useNavigate();
  const create = useCreateProject();
  const [name, setName] = useState('');
  const [rootPath, setRootPath] = useState('');
  const [description, setDescription] = useState('');

  const submit = (e: FormEvent) => {
    e.preventDefault();
    const trimmed = name.trim();
    if (!trimmed) return;
    create.mutate(
      {
        name: trimmed,
        ...(rootPath.trim() ? { rootPath: rootPath.trim() } : {}),
        ...(description.trim() ? { description: description.trim() } : {}),
      },
      {
        onSuccess: (project) => {
          onDone();
          navigate(`/projects/${project.id}`);
        },
      },
    );
  };

  return (
    <form onSubmit={submit} className="space-y-3">
      <div>
        <label className={label} htmlFor="p-name">
          Name
        </label>
        <input
          id="p-name"
          className={input}
          value={name}
          onChange={(e) => setName(e.target.value)}
          autoFocus
          required
          maxLength={200}
        />
      </div>
      <div>
        <label className={label} htmlFor="p-root">
          Root path
        </label>
        <input
          id="p-root"
          className={input}
          value={rootPath}
          onChange={(e) => setRootPath(e.target.value)}
          placeholder="C:\code\my-project"
          maxLength={1000}
        />
      </div>
      <div>
        <label className={label} htmlFor="p-desc">
          Description
        </label>
        <textarea
          id="p-desc"
          className={input}
          rows={3}
          value={description}
          onChange={(e) => setDescription(e.target.value)}
          maxLength={5000}
        />
      </div>
      {create.error && <p className="text-sm text-red-text">{create.error.message}</p>}
      <div className="flex justify-end gap-2">
        <button type="button" className={btn} onClick={onDone}>
          Cancel
        </button>
        <button type="submit" className={btnPrimary} disabled={create.isPending || !name.trim()}>
          {create.isPending ? 'Creating...' : 'Create project'}
        </button>
      </div>
    </form>
  );
}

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
  const [searchParams, setSearchParams] = useSearchParams();
  const open = searchParams.get('new') === '1';
  const setOpen = useCallback(
    (next: boolean) =>
      setSearchParams(
        (prev) => {
          const sp = new URLSearchParams(prev);
          if (next) sp.set('new', '1');
          else sp.delete('new');
          return sp;
        },
        { replace: true },
      ),
    [setSearchParams],
  );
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
      <header className="flex flex-wrap items-center justify-between gap-4">
        <div className="flex min-w-0 flex-col gap-0.5">
          <h1 className="text-2xl font-bold tracking-[-0.01em]">Projects</h1>
          {data && <p className="text-muted">{subline}</p>}
        </div>
        <button type="button" className={btnPrimary} onClick={() => setOpen(true)} title="New project (n)">
          New project
        </button>
      </header>

      {isPending && <Loading />}
      {error && <EmptyState title="Could not load projects" description={error.message} />}
      {data && data.length === 0 && (
        <EmptyState
          title="No projects yet"
          description="Create one here, or let an agent register itself via the MCP server."
        >
          <button type="button" className={btnPrimary} onClick={() => setOpen(true)}>
            New project
          </button>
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
      {data && <ShortcutsFooter />}

      <Modal open={open} onClose={() => setOpen(false)} title="New project">
        <NewProjectForm onDone={() => setOpen(false)} />
      </Modal>
    </div>
  );
}
