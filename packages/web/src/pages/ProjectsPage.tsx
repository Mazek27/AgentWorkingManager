import { useCallback, useMemo, useState } from 'react';
import type { FormEvent } from 'react';
import { Link, useNavigate, useSearchParams } from 'react-router';
import { EmptyState, Loading } from '../components/EmptyState';
import { Modal } from '../components/Modal';
import { useHotkeys } from '../hooks/useHotkeys';
import { useListSelection } from '../hooks/useListSelection';
import { useScrollIntoViewWhen } from '../hooks/useScrollIntoViewWhen';
import { isInteractiveTarget } from '../lib/shortcuts';
import { useCreateProject, useProjects } from '../api/queries';
import type { ProjectWithCounts } from '../api/queries';
import { btn, btnPrimary, card, input, label, selectedRing } from '../lib/ui';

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
      {create.error && <p className="text-sm text-red-600 dark:text-red-400">{create.error.message}</p>}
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

function ProjectCard({ project, selected = false }: { project: ProjectWithCounts; selected?: boolean }) {
  const ref = useScrollIntoViewWhen<HTMLAnchorElement>(selected);
  const c = project.taskCounts;
  const chips: Array<[string, number, string]> = [
    ['todo', c.todo, 'bg-slate-100 text-slate-700 dark:bg-slate-800 dark:text-slate-200'],
    ['in progress', c.in_progress, 'bg-blue-100 text-blue-800 dark:bg-blue-950 dark:text-blue-200'],
    ['blocked', c.blocked, 'bg-amber-100 text-amber-800 dark:bg-amber-950 dark:text-amber-200'],
    ['done', c.done, 'bg-emerald-100 text-emerald-800 dark:bg-emerald-950 dark:text-emerald-200'],
  ];
  return (
    <Link
      ref={ref}
      to={`/projects/${project.id}`}
      aria-current={selected ? 'true' : undefined}
      data-selected={selected || undefined}
      className={`${card} block min-w-0 p-4 transition-shadow hover:shadow-md ${selected ? selectedRing : ''}`}
    >
      <h2 className="font-semibold">{project.name}</h2>
      {project.rootPath && (
        <p className="mt-0.5 truncate font-mono text-xs text-slate-500 dark:text-zinc-400">
          {project.rootPath}
        </p>
      )}
      {project.description && (
        <p className="mt-2 line-clamp-2 text-sm text-slate-600 dark:text-zinc-300">
          {project.description}
        </p>
      )}
      <div className="mt-3 flex flex-wrap items-center gap-1.5 text-xs">
        <span className="mr-1 text-slate-500 dark:text-zinc-400">
          {c.total} task{c.total === 1 ? '' : 's'}
        </span>
        {chips
          .filter(([, n]) => n > 0)
          .map(([name, n, cls]) => (
            <span key={name} className={`rounded-full px-2 py-0.5 font-medium ${cls}`}>
              {n} {name}
            </span>
          ))}
        {project.archivedCount > 0 && (
          <span
            className="rounded-full bg-slate-100 px-2 py-0.5 font-medium text-slate-500 dark:bg-zinc-800 dark:text-zinc-400"
            title="Archived done tasks (not counted above)"
          >
            {project.archivedCount} archived
          </span>
        )}
        {project.openQuestions > 0 && (
          <span
            className="rounded-full bg-violet-100 px-2 py-0.5 font-medium text-violet-800 dark:bg-violet-950 dark:text-violet-200"
            title="Open questions from agents waiting for your answer"
          >
            {project.openQuestions} waiting
          </span>
        )}
      </div>
    </Link>
  );
}

export function ProjectsPage() {
  const { data, isPending, error } = useProjects();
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

  return (
    <div>
      <div className="mb-4 flex items-center justify-between">
        <h1 className="text-xl font-semibold">Projects</h1>
        <button type="button" className={btnPrimary} onClick={() => setOpen(true)}>
          New project
        </button>
      </div>

      {isPending && <Loading />}
      {error && <EmptyState title="Could not load projects" description={error.message} />}
      {data && data.length === 0 && (
        <EmptyState
          title="No projects yet"
          description="Create one here, or let an agent register itself via the MCP server."
        />
      )}
      {data && data.length > 0 && (
        <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
          {data.map((p) => (
            <ProjectCard key={p.id} project={p} selected={p.id === selection.selectedId} />
          ))}
        </div>
      )}

      <Modal open={open} onClose={() => setOpen(false)} title="New project">
        <NewProjectForm onDone={() => setOpen(false)} />
      </Modal>
    </div>
  );
}
