import { useCallback, useMemo, useState } from 'react';
import { useNavigate, useSearchParams } from 'react-router';
import type { TaskRef } from '@awm/shared';
import {
  useArchiveDone,
  useGithubStatus,
  useMilestones,
  useMoveTask,
  useProjectActivity,
  useProjectQuestions,
  useTasks,
  useTrash,
} from '../api/queries';
import { ActivityTimeline } from '../components/ActivityTimeline';
import { MessagesPanel } from '../components/MessagesPanel';
import { ProjectNotesPanel } from '../components/ProjectNotesPanel';
import { ConfirmDialog } from '../components/ConfirmDialog';
import { EmptyState, Loading } from '../components/EmptyState';
import { ExportModal } from '../components/ExportModal';
import { GithubImportModal } from '../components/GithubImportModal';
import { KanbanBoard } from '../components/KanbanBoard';
import { MilestonesModal } from '../components/MilestonesModal';
import { QuestionPrompt } from '../components/QuestionPrompt';
import { useProjectLayout } from '../components/shell/ProjectLayout';
import { SortableList } from '../components/SortableList';
import { MilestoneNamesContext, TaskCard, taskHref } from '../components/TaskCard';
import { TASK_SEARCH_ID, TaskFilterBar, type FilterChange, type FilterCounts } from '../components/TaskFilterBar';
import { TemplatesModal } from '../components/TemplatesModal';
import { TrashList } from '../components/TrashList';
import { useHotkeys } from '../hooks/useHotkeys';
import { useListSelection } from '../hooks/useListSelection';
import { groupByStatus } from '../lib/board';
import { projectTabHref, type ProjectTab } from '../lib/nav';
import { isInteractiveTarget } from '../lib/shortcuts';
import { BOARD_STATUSES } from '../lib/format';
import { toggleTrashParam, trashCount } from '../lib/trash';
import {
  EMPTY_FILTERS,
  hasActiveFilters,
  matchesLocal,
  parseFilters,
  toApiQuery,
  toSearchParams,
} from '../lib/taskFilters';
import { btn, card } from '../lib/ui';

type AsideTab = 'activity' | 'messages';

/** The Board (`/projects/:id`) and List (`/projects/:id/list`) tabs: the route decides the view. */
export function ProjectPage({ view }: { view: Extract<ProjectTab, 'board' | 'list'> }) {
  const { project, agents: agentList, openNewTask } = useProjectLayout();
  const projectId = project.id;
  const [searchParams, setSearchParams] = useSearchParams();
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
  const activity = useProjectActivity(projectId);
  const questions = useProjectQuestions(projectId, 'open');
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
      n: openNewTask,
      t: () => void navigate(projectTabHref(projectId, 'timeline')),
      '/': () => {
        const search = document.getElementById(TASK_SEARCH_ID);
        if (!(search instanceof HTMLInputElement)) return false;
        search.focus();
        search.select();
      },
      Escape: () => (selection.clear() ? undefined : false),
    },
  );

  return (
    <MilestoneNamesContext.Provider value={milestoneNames}>
    <div>
      {/* Project tools (Export / Templates / Milestones / GitHub import) move to the Settings tab in UI-A T11. */}
      <div className="mb-4 flex flex-wrap items-center justify-end gap-2">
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
      </div>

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
            agents={agentList}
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
                <MessagesPanel projectId={projectId} agents={agentList} />
              )}
            </div>
          </div>
        </aside>
      </div>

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
      <GithubImportModal project={project} open={githubOpen} onClose={() => setGithubOpen(false)} />
      <ExportModal
        projectId={projectId}
        projectName={project.name}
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
