import { useCallback, useMemo, useState } from 'react';
import type { FormEvent } from 'react';
import { Link, useNavigate, useParams, useSearchParams } from 'react-router';
import type { Agent, Project, TaskRef } from '@awm/shared';
import {
  useArchiveDone,
  useCreateTask,
  useGithubStatus,
  useMilestones,
  useMoveTask,
  useProject,
  useProjectActivity,
  useProjectAgents,
  useProjectQuestions,
  useTasks,
  useTemplates,
  useTrash,
  useUpdateProject,
} from '../api/queries';
import { ActivityTimeline } from '../components/ActivityTimeline';
import { DefinitionOfDoneCard } from '../components/DefinitionOfDoneCard';
import { MessagesPanel } from '../components/MessagesPanel';
import { ProjectMetricsPanel } from '../components/ProjectMetricsPanel';
import { ProjectNotesPanel } from '../components/ProjectNotesPanel';
import { AgentChip } from '../components/AgentChip';
import { ConfirmDialog } from '../components/ConfirmDialog';
import { EmptyState, Loading } from '../components/EmptyState';
import { ExportModal } from '../components/ExportModal';
import { GithubImportModal } from '../components/GithubImportModal';
import { KanbanBoard } from '../components/KanbanBoard';
import { MilestonesModal } from '../components/MilestonesModal';
import { Modal } from '../components/Modal';
import { QuestionPrompt } from '../components/QuestionPrompt';
import { SortableList } from '../components/SortableList';
import { MilestoneNamesContext, TaskCard, taskHref } from '../components/TaskCard';
import { TASK_SEARCH_ID, TaskFilterBar, type FilterChange, type FilterCounts } from '../components/TaskFilterBar';
import { MarkdownText } from '../components/MarkdownText';
import { TemplatesModal } from '../components/TemplatesModal';
import { TrashList } from '../components/TrashList';
import { useHotkeys } from '../hooks/useHotkeys';
import { useListSelection } from '../hooks/useListSelection';
import { useProjectView, type ProjectView } from '../hooks/useProjectView';
import { groupByStatus } from '../lib/board';
import { isInteractiveTarget } from '../lib/shortcuts';
import { BOARD_STATUSES, splitLines } from '../lib/format';
import { toggleTrashParam, trashCount } from '../lib/trash';
import {
  EMPTY_FILTERS,
  hasActiveFilters,
  matchesLocal,
  parseFilters,
  toApiQuery,
  toSearchParams,
} from '../lib/taskFilters';
import { btn, btnPrimary, card, input, label, mutedText } from '../lib/ui';

type AsideTab = 'activity' | 'messages';

/** List / Board switch (a two-button segmented control). */
function ViewToggle({ view, onChange }: { view: ProjectView; onChange: (view: ProjectView) => void }) {
  return (
    <div role="group" aria-label="View" className="inline-flex rounded-md border border-slate-300 p-0.5 dark:border-zinc-700">
      {(['list', 'board'] as const).map((v) => (
        <button
          key={v}
          type="button"
          aria-pressed={view === v}
          onClick={() => onChange(v)}
          className={`rounded px-2.5 py-1 text-sm font-medium ${view === v ? 'bg-slate-900 text-white dark:bg-zinc-100 dark:text-zinc-900' : 'text-slate-600 hover:bg-slate-100 dark:text-zinc-400 dark:hover:bg-zinc-800'}`}
        >
          {v === 'list' ? 'List' : 'Board'}
        </button>
      ))}
    </div>
  );
}

/** Stale agents last; otherwise the server order (newest seen first). */
const staleLast = (agents: Agent[]) => [...agents.filter((a) => !a.staleAt), ...agents.filter((a) => a.staleAt)];

/**
 * Click-to-edit repository URL (http/https; used to link files and commits). Empty clears it; the server
 * strips a trailing "/" and ".git" and answers 400 for other schemes, shown inline.
 */
function RepoUrlEditor({ project }: { project: Project }) {
  const update = useUpdateProject();
  const [editing, setEditing] = useState(false);
  const [value, setValue] = useState(project.repoUrl ?? '');

  const save = () => {
    const v = value.trim();
    if (v === (project.repoUrl ?? '')) {
      setEditing(false);
      return;
    }
    update.mutate({ id: project.id, patch: { repoUrl: v || null } }, { onSuccess: () => setEditing(false) });
  };

  if (editing) {
    return (
      <div className="mt-1 max-w-xl">
        <input
          aria-label="Repository URL"
          className={`${input} font-mono text-xs`}
          value={value}
          autoFocus
          maxLength={500}
          placeholder="https://github.com/owner/repo"
          disabled={update.isPending}
          onChange={(e) => setValue(e.target.value)}
          onBlur={save}
          onKeyDown={(e) => {
            if (e.key === 'Enter') save();
            if (e.key === 'Escape') {
              setValue(project.repoUrl ?? '');
              update.reset();
              setEditing(false);
            }
          }}
        />
        {update.error && <p className="mt-1 text-xs text-red-600 dark:text-red-400">{update.error.message}: http(s) URL expected</p>}
      </div>
    );
  }
  return (
    <p className="mt-0.5 flex min-w-0 items-center gap-2 text-xs text-slate-500 dark:text-zinc-400">
      <span className="shrink-0">Repo:</span>
      {project.repoUrl ? (
        <a
          href={project.repoUrl}
          target="_blank"
          rel="noreferrer noopener"
          className="truncate font-mono text-blue-700 hover:underline dark:text-blue-400"
          title={project.repoUrl}
        >
          {project.repoUrl}
        </a>
      ) : (
        <span>not set (file and commit links use it)</span>
      )}
      <button
        type="button"
        className="shrink-0 underline-offset-2 hover:text-slate-800 hover:underline dark:hover:text-zinc-100"
        onClick={() => {
          setValue(project.repoUrl ?? '');
          setEditing(true);
        }}
      >
        {project.repoUrl ? 'Edit' : 'Set'}
      </button>
    </p>
  );
}

function NewTaskForm({ projectId, onDone }: { projectId: string; onDone: () => void }) {
  const create = useCreateTask(projectId);
  const tasks = useTasks(projectId);
  const [title, setTitle] = useState('');
  const [description, setDescription] = useState('');
  const [subtasks, setSubtasks] = useState('');
  const [blockedBy, setBlockedBy] = useState<string[]>([]);
  const templates = useTemplates(projectId);
  const [templateName, setTemplateName] = useState('');
  const milestones = useMilestones(projectId);
  const [milestoneId, setMilestoneId] = useState('');
  const template = (templates.data ?? []).find((t) => t.name === templateName) ?? null;
  const openTasks = (tasks.data ?? []).filter((t) => t.status !== 'done');

  const submit = (e: FormEvent) => {
    e.preventDefault();
    const t = title.trim();
    if (!t) return;
    const lines = splitLines(subtasks);
    create.mutate(
      {
        title: t,
        ...(description.trim() ? { description: description.trim() } : {}),
        ...(lines.length > 0 ? { subtasks: lines } : {}),
        ...(blockedBy.length > 0 ? { blockedBy } : {}),
        ...(template ? { template: template.name } : {}),
        ...(milestoneId ? { milestoneId } : {}),
      },
      { onSuccess: onDone },
    );
  };

  return (
    <form onSubmit={submit} className="space-y-3">
      <div>
        <label className={label} htmlFor="t-title">
          Title
        </label>
        <input
          id="t-title"
          className={input}
          value={title}
          onChange={(e) => setTitle(e.target.value)}
          autoFocus
          required
          maxLength={300}
        />
      </div>
      <div>
        <label className={label} htmlFor="t-desc">
          Description
        </label>
        <textarea
          id="t-desc"
          className={input}
          rows={3}
          value={description}
          onChange={(e) => setDescription(e.target.value)}
        />
      </div>
      {templates.data && templates.data.length > 0 && (
        <div>
          <label className={label} htmlFor="t-template">
            Template
          </label>
          <select
            id="t-template"
            className={input}
            value={templateName}
            onChange={(e) => setTemplateName(e.target.value)}
          >
            <option value="">None</option>
            {templates.data.map((t) => (
              <option key={t.id} value={t.name}>
                {t.name} ({t.subtasks.length} step{t.subtasks.length === 1 ? '' : 's'})
              </option>
            ))}
          </select>
        </div>
      )}
      {milestones.data && milestones.data.length > 0 && (
        <div>
          <label className={label} htmlFor="t-milestone">
            Milestone
          </label>
          <select id="t-milestone" className={input} value={milestoneId} onChange={(e) => setMilestoneId(e.target.value)}>
            <option value="">None</option>
            {milestones.data.map((m) => (
              <option key={m.id} value={m.id}>
                {m.name}
              </option>
            ))}
          </select>
        </div>
      )}
      <div>
        <label className={label} htmlFor="t-sub">
          Subtasks (one per line)
        </label>
        <textarea
          id="t-sub"
          className={input}
          rows={4}
          value={subtasks}
          onChange={(e) => setSubtasks(e.target.value)}
        />
        {template && (
          <div className={`mt-1 text-xs ${mutedText}`}>
            <p>
              + {template.subtasks.length} template step{template.subtasks.length === 1 ? '' : 's'} after these:
            </p>
            <ol className="ml-4 list-decimal">
              {template.subtasks.map((step, i) => (
                <li key={i}>{step}</li>
              ))}
            </ol>
          </div>
        )}
      </div>
      {openTasks.length > 0 && (
        <div>
          <label className={label} htmlFor="t-deps">
            Blocked by (optional; Ctrl/Cmd-click to select several)
          </label>
          <select
            id="t-deps"
            multiple
            className={input}
            size={Math.min(5, openTasks.length)}
            value={blockedBy}
            onChange={(e) => setBlockedBy(Array.from(e.target.selectedOptions, (o) => o.value))}
          >
            {openTasks.map((t) => (
              <option key={t.id} value={t.id}>
                {t.title}
              </option>
            ))}
          </select>
        </div>
      )}
      {create.error && <p className="text-sm text-red-600 dark:text-red-400">{create.error.message}</p>}
      <div className="flex justify-end gap-2">
        <button type="button" className={btn} onClick={onDone}>
          Cancel
        </button>
        <button type="submit" className={btnPrimary} disabled={create.isPending || !title.trim()}>
          {create.isPending ? 'Creating...' : 'Create task'}
        </button>
      </div>
    </form>
  );
}

export function ProjectPage() {
  const { projectId = '' } = useParams();
  const project = useProject(projectId);
  const [searchParams, setSearchParams] = useSearchParams();
  const [view, setView] = useProjectView(projectId);
  const board = view === 'board';
  const urlFilters = useMemo(() => parseFilters(searchParams), [searchParams]);
  // On the board the columns are the status filter, so a `status` in the URL is ignored there (and kept for List).
  const filters = useMemo(() => (board ? { ...urlFilters, status: null } : urlFilters), [board, urlFilters]);
  // Unfiltered list (archived ones too while "Show archived" is on): tab counts, dependency/question titles
  // (taskIndex), "Archive done". Without the toggle it is the query NewTaskForm shares.
  const tasks = useTasks(projectId, filters.archived ? { includeArchived: true } : undefined);
  const archiveDone = useArchiveDone(projectId);
  const moveTask = useMoveTask(projectId);
  const [confirmArchive, setConfirmArchive] = useState(false);
  const apiQuery = useMemo(() => toApiQuery(filters), [filters]);
  // Server-filtered list (the unfiltered query itself when no server-side filter is active).
  const filtered = useTasks(projectId, apiQuery);
  const agents = useProjectAgents(projectId);
  const activity = useProjectActivity(projectId);
  const questions = useProjectQuestions(projectId, 'open');
  const [open, setOpen] = useState(false);
  const [templatesOpen, setTemplatesOpen] = useState(false);
  const [milestonesOpen, setMilestonesOpen] = useState(false);
  const milestones = useMilestones(projectId);
  const milestoneNames = useMemo(
    () => new Map<string, string>((milestones.data ?? []).map((m) => [m.id, m.name])),
    [milestones.data],
  );
  const [exportOpen, setExportOpen] = useState(false);
  const [githubOpen, setGithubOpen] = useState(false);
  const githubStatus = useGithubStatus();
  const [asideTab, setAsideTab] = useState<AsideTab>('activity');
  // Trash view (`?trash=1`): replaces the task list / board; the filters stay in the URL for when it closes.
  const trash = useTrash(projectId);
  const trashOpen = searchParams.get('trash') === '1';
  const toggleTrash = useCallback(() => setSearchParams((prev) => toggleTrashParam(prev)), [setSearchParams]);

  // Project totals (not narrowed by the other filters); "N of M" below shows the filtered result.
  const counts = useMemo(() => {
    const c: FilterCounts = { all: 0, todo: 0, in_progress: 0, blocked: 0, done: 0, orphaned: 0, needsInput: 0, archived: 0 };
    for (const t of tasks.data ?? []) {
      c.all += 1;
      c[t.status] += 1;
      if (t.orphaned) c.orphaned += 1;
      if (t.openQuestions > 0) c.needsInput += 1;
      if (t.archivedAt) c.archived += 1;
    }
    return c;
  }, [tasks.data]);
  // Done tasks that "Archive done" would archive now.
  const archivableCount = counts.done - counts.archived;

  const onArchiveDone = () => archiveDone.mutate(0, { onSuccess: () => setConfirmArchive(false) });

  // Search typing replaces the history entry; the other controls push, so Back undoes them.
  const changeFilters = useCallback<FilterChange>(
    (patch, opts) => setSearchParams((prev) => toSearchParams({ ...parseFilters(prev), ...patch }, prev), opts),
    [setSearchParams],
  );
  const filtersActive = hasActiveFilters(filters);
  // Reordering works on the project-wide order, so only the full, unfiltered list (archived hidden) is sortable.
  const reorderable = !filtersActive && !filters.archived;

  const taskIndex = useMemo(
    () => new Map<string, TaskRef>((tasks.data ?? []).map((t) => [t.id, { id: t.id, title: t.title, status: t.status }])),
    [tasks.data],
  );

  const visible = useMemo(
    () => (filtered.data ?? []).filter((t) => matchesLocal(t, filters)),
    [filtered.data, filters],
  );

  // Keyboard navigation (see lib/shortcuts): the list is one column, the board one column per status.
  const navigate = useNavigate();
  const navColumns = useMemo(() => {
    if (trashOpen) return [[]];
    if (!board) return [visible.map((t) => t.id)];
    const cols = groupByStatus(visible);
    return BOARD_STATUSES.map((s) => cols[s]);
  }, [board, visible, trashOpen]);
  const selection = useListSelection(navColumns, `${projectId}|${view}|${searchParams.toString()}`);
  const openSelected = (e: KeyboardEvent) => {
    // Enter on a focused link / button keeps its own meaning.
    if (e.key === 'Enter' && isInteractiveTarget(e.target)) return false;
    const task = visible.find((t) => t.id === selection.selectedId);
    if (!task) return false;
    navigate(taskHref(task));
  };
  useHotkeys(
    {
      j: () => void selection.move('down'),
      k: () => void selection.move('up'),
      ...(board ? { h: () => void selection.move('left'), l: () => void selection.move('right') } : {}),
      o: openSelected,
      Enter: openSelected,
      n: () => setOpen(true),
      t: () => void navigate(`/projects/${projectId}/timeline`),
      '/': () => {
        const search = document.getElementById(TASK_SEARCH_ID);
        if (!(search instanceof HTMLInputElement)) return false;
        search.focus();
        search.select();
      },
      Escape: () => (selection.clear() ? undefined : false),
    },
    { enabled: !!project.data },
  );

  if (project.isPending) return <Loading />;
  if (project.error) {
    return (
      <EmptyState title="Could not load project" description={project.error.message}>
        <Link to="/" className={btn}>
          Back to projects
        </Link>
      </EmptyState>
    );
  }

  return (
    <MilestoneNamesContext.Provider value={milestoneNames}>
    <div>
      <div className="mb-4 flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0">
          <h1 className="text-xl font-semibold">{project.data.name}</h1>
          {project.data.rootPath && (
            <p className="truncate font-mono text-xs text-slate-500 dark:text-zinc-400">
              {project.data.rootPath}
            </p>
          )}
          <RepoUrlEditor key={project.data.repoUrl ?? ''} project={project.data} />
          {project.data.githubRepo && (
            <p className="mt-0.5 flex min-w-0 items-center gap-2 text-xs text-slate-500 dark:text-zinc-400">
              <span className="shrink-0">GitHub:</span>
              <a
                href={`https://github.com/${project.data.githubRepo}`}
                target="_blank"
                rel="noopener noreferrer"
                className="truncate font-mono text-blue-700 hover:underline dark:text-blue-400"
              >
                {project.data.githubRepo}
              </a>
            </p>
          )}
          {project.data.description && (
            <MarkdownText source={project.data.description} className="mt-1 text-sm text-slate-600 dark:text-zinc-300" />
          )}
        </div>
        <div className="flex flex-wrap gap-2">
          {archivableCount > 0 && (
            <button
              type="button"
              className={btn}
              onClick={() => {
                archiveDone.reset();
                setConfirmArchive(true);
              }}
              disabled={archiveDone.isPending}
              title="Hide every done task from the list and from agents (reversible)"
            >
              {archiveDone.isPending ? 'Archiving...' : `Archive done (${archivableCount})`}
            </button>
          )}
          <ViewToggle view={view} onChange={setView} />
          <Link to={`/projects/${projectId}/timeline`} className={btn} title="Agent sessions over time (t)">
            Timeline
          </Link>
          <button
            type="button"
            className={btn}
            onClick={() => setExportOpen(true)}
            title="Changelog of the done tasks (Markdown preview, copy, download)"
          >
            Export
          </button>
          <button type="button" className={btn} onClick={() => setTemplatesOpen(true)}>
            Templates
          </button>
          <button type="button" className={btn} onClick={() => setMilestonesOpen(true)} title="Group tasks into milestones">
            Milestones{milestones.data && milestones.data.length > 0 ? ` (${milestones.data.length})` : ''}
          </button>
          <Link to={`/projects/${projectId}/webhooks`} className={btn} title="Send events to Slack, Discord, ntfy or any URL">
            Webhooks
          </Link>
          {githubStatus.data?.enabled !== false && (
            <button
              type="button"
              className={btn}
              onClick={() => setGithubOpen(true)}
              title="Import issues of the project's GitHub repository as tasks"
            >
              Import from GitHub
            </button>
          )}
          <button type="button" className={btnPrimary} onClick={() => setOpen(true)}>
            New task
          </button>
        </div>
      </div>

      <DefinitionOfDoneCard project={project.data} />

      <div className={`${card} mb-4 flex flex-wrap items-center gap-x-5 gap-y-1 px-3 py-2`}>
        <span className="text-xs font-medium uppercase tracking-wide text-slate-500 dark:text-zinc-400">
          Agents
        </span>
        {agents.data && agents.data.length === 0 && (
          <span className="text-sm text-slate-500 dark:text-zinc-400">None registered yet</span>
        )}
        {agents.data && staleLast(agents.data).map((a) => <AgentChip key={a.id} agent={a} />)}
      </div>

      <ProjectMetricsPanel projectId={projectId} />

      {questions.data && questions.data.length > 0 && (
        <section
          aria-labelledby="questions-heading"
          className="mb-4 rounded-lg border border-violet-200 p-3 dark:border-violet-900"
        >
          <h2 id="questions-heading" className="mb-2 text-sm font-semibold text-violet-800 dark:text-violet-200">
            {questions.data.length} question{questions.data.length === 1 ? '' : 's'} waiting for you
          </h2>
          <div className="space-y-2">
            {questions.data.map((q) => (
              <QuestionPrompt
                key={q.id}
                question={q}
                task={{ id: q.taskId, title: taskIndex.get(q.taskId)?.title ?? `#${q.taskId}` }}
              />
            ))}
          </div>
        </section>
      )}

      <div className={board ? 'grid gap-6' : 'grid gap-6 md:grid-cols-[minmax(0,1fr)_20rem]'}>
        <section className="min-w-0">
          <TaskFilterBar
            filters={filters}
            counts={counts}
            agents={agents.data ?? []}
            milestones={milestones.data ?? []}
            onChange={changeFilters}
            hideStatus={board}
            trash={{ count: trashCount(trash.data), open: trashOpen, onToggle: toggleTrash }}
          />

          {trashOpen ? (
            <>
              {trash.isPending && <Loading />}
              {trash.error && <EmptyState title="Could not load the trash" description={trash.error.message} />}
              {trash.data && <TrashList projectId={projectId} trash={trash.data} />}
            </>
          ) : (
            <>
              {filtered.isPending && <Loading />}
              {filtered.error && <EmptyState title="Could not load tasks" description={filtered.error.message} />}
              {archiveDone.error && <p className="mb-2 text-sm text-red-600 dark:text-red-400">{archiveDone.error.message}</p>}
              {filtered.data && filtersActive && (
                <p className="mb-2 text-xs text-slate-500 dark:text-zinc-400" aria-live="polite">
                  {visible.length} of {counts.all} task{counts.all === 1 ? '' : 's'}
                </p>
              )}
              {filtered.data && visible.length === 0 && (filtersActive || !board) && (
                filtersActive ? (
                  <EmptyState title="No tasks match these filters">
                    <button
                      type="button"
                      className={btn}
                      onClick={() => changeFilters({ ...EMPTY_FILTERS, archived: filters.archived })}
                    >
                      Clear filters
                    </button>
                  </EmptyState>
                ) : (
                  <EmptyState title="No tasks yet" description="Create a task, or let an agent add some." />
                )
              )}
              {!reorderable && visible.length > 1 && (
                <p className="mb-2 text-xs text-slate-500 dark:text-zinc-400">
                  Clear the filters{filters.archived ? ' and hide archived tasks' : ''} to{' '}
                  {board ? 'move cards' : 'reorder tasks'}.
                </p>
              )}
              {board ? (
                filtered.data &&
                (visible.length > 0 || !filtersActive) && (
                  <div className={filtered.isPlaceholderData ? 'opacity-60' : ''}>
                    <KanbanBoard
                      projectId={projectId}
                      tasks={visible}
                      taskIndex={taskIndex}
                      disabled={!reorderable}
                      selectedId={selection.selectedId}
                    />
                  </div>
                )
              ) : (
                <>
                  {moveTask.error && (
                    <p className="mb-2 text-sm text-red-600 dark:text-red-400">Could not reorder: {moveTask.error.message}</p>
                  )}
                  <SortableList
                    items={visible}
                    label="Task"
                    disabled={!reorderable}
                    className={`space-y-2 ${filtered.isPlaceholderData ? 'opacity-60' : ''}`}
                    onMove={(id, beforeId) => moveTask.mutate({ id, beforeId })}
                  >
                    {(t) => <TaskCard task={t} taskIndex={taskIndex} selected={t.id === selection.selectedId} />}
                  </SortableList>
                </>
              )}
            </>
          )}
        </section>

        <aside className={board ? 'grid gap-4 md:grid-cols-2 md:items-start' : undefined}>
          <ProjectNotesPanel projectId={projectId} />
          <div>
            <div className="mb-3 flex gap-1" role="tablist" aria-label="Project feed">
              {(['activity', 'messages'] as const).map((t) => (
                <button
                  key={t}
                  type="button"
                  role="tab"
                  id={`aside-tab-${t}`}
                  aria-selected={asideTab === t}
                  aria-controls="aside-panel"
                  onClick={() => setAsideTab(t)}
                  className={`rounded-md px-2.5 py-1 text-sm font-semibold ${asideTab === t ? 'bg-slate-900 text-white dark:bg-zinc-100 dark:text-zinc-900' : 'text-slate-600 hover:bg-slate-200 dark:text-zinc-400 dark:hover:bg-zinc-800'}`}
                >
                  {t === 'activity' ? 'Activity' : 'Messages'}
                </button>
              ))}
            </div>
            <div id="aside-panel" role="tabpanel" aria-labelledby={`aside-tab-${asideTab}`} className={`${card} p-3`}>
              {asideTab === 'activity' ? (
                <>
                  {activity.isPending && <Loading />}
                  {activity.error && <p className="text-sm text-red-600 dark:text-red-400">{activity.error.message}</p>}
                  {activity.data && <ActivityTimeline activity={activity.data} linkTasks />}
                </>
              ) : (
                <MessagesPanel projectId={projectId} agents={agents.data ?? []} />
              )}
            </div>
          </div>
        </aside>
      </div>

      <Modal open={open} onClose={() => setOpen(false)} title="New task">
        <NewTaskForm projectId={projectId} onDone={() => setOpen(false)} />
      </Modal>
      <TemplatesModal projectId={projectId} open={templatesOpen} onClose={() => setTemplatesOpen(false)} />
      <MilestonesModal
        projectId={projectId}
        open={milestonesOpen}
        onClose={() => setMilestonesOpen(false)}
        onShowTasks={(id) => {
          if (trashOpen) toggleTrash();
          changeFilters({ milestone: id });
        }}
      />
      <GithubImportModal project={project.data} open={githubOpen} onClose={() => setGithubOpen(false)} />
      <ExportModal
        projectId={projectId}
        projectName={project.data.name}
        open={exportOpen}
        onClose={() => setExportOpen(false)}
      />
      <ConfirmDialog
        open={confirmArchive}
        title="Archive done tasks"
        confirmLabel={`Archive ${archivableCount}`}
        pendingLabel="Archiving..."
        danger={false}
        pending={archiveDone.isPending}
        error={archiveDone.error}
        onCancel={() => setConfirmArchive(false)}
        onConfirm={onArchiveDone}
      >
        {`Archive ${archivableCount} done task${archivableCount === 1 ? '' : 's'}? Archived tasks are hidden from the list and from agents (Show archived lists them; Unarchive restores one).`}
      </ConfirmDialog>
    </div>
    </MilestoneNamesContext.Provider>
  );
}
