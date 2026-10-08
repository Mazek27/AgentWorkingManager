import { useMemo, useState } from 'react';
import { useProjectQuestions } from '../../api/queries';
import { ArchiveDoneDialog } from '../../components/ArchiveDoneDialog';
import { BoardFilters } from '../../components/BoardFilters';
import { EmptyState, Loading } from '../../components/EmptyState';
import { KanbanBoard } from '../../components/KanbanBoard';
import { LoadMore } from '../../components/LoadMore';
import { QuestionsBanner } from '../../components/QuestionsBanner';
import { useProjectLayout } from '../../components/shell/ProjectLayout';
import { MilestoneNamesContext } from '../../components/TaskChips';
import { TrashList } from '../../components/TrashList';
import { useProjectTasks } from '../../hooks/useProjectTasks';
import { btn, mutedText } from '../../lib/ui';

/**
 * The Board tab (`/projects/:id`, spec 3.1): search + agent filter in the tab bar (more filters behind a
 * disclosure), the single-line questions banner, then the kanban columns, each paged (infinite scroll at its end).
 * Hotkeys, URL filters, the trash view and the keyboard selection come from `useProjectTasks`; the "New task"
 * modal from the project layout.
 */
export function BoardPage() {
  const { project, agents, openNewTask } = useProjectLayout();
  const projectId = project.id;
  const pt = useProjectTasks({ projectId, view: 'board', openNewTask });
  const { feed, columns, visible, counts, filtersActive, reorderable, trash } = pt;
  const totals = useMemo(
    () => ({
      todo: columns.todo.total,
      in_progress: columns.in_progress.total,
      blocked: columns.blocked.total,
      done: columns.done.total,
    }),
    [columns.todo.total, columns.in_progress.total, columns.blocked.total, columns.done.total],
  );
  const partial = {
    todo: columns.todo.hasNextPage,
    in_progress: columns.in_progress.hasNextPage,
    blocked: columns.blocked.hasNextPage,
    done: columns.done.hasNextPage,
  };
  const questions = useProjectQuestions(projectId, 'open');
  const [confirmArchive, setConfirmArchive] = useState(false);

  return (
    <MilestoneNamesContext.Provider value={pt.milestoneNames}>
      <div className="flex flex-col gap-[18px]">
        <BoardFilters
          filters={pt.filters}
          counts={counts}
          agents={agents}
          milestones={pt.milestones.data ?? []}
          onChange={pt.changeFilters}
          trash={{ count: trash.count, open: trash.open, onToggle: trash.toggle }}
        />

        {!trash.open && <QuestionsBanner questions={questions.data ?? []} taskIndex={pt.taskIndex} />}

        {trash.open ? (
          <div>
            {trash.query.isPending && <Loading />}
            {trash.query.error && <EmptyState title="Could not load the trash" description={trash.query.error.message} />}
            {trash.query.data && <TrashList projectId={projectId} trash={trash.query.data} />}
          </div>
        ) : (
          <div className="flex flex-col gap-2">
            {feed.isPending && <Loading />}
            {feed.error && <EmptyState title="Could not load tasks" description={feed.error.message} />}
            {feed.loaded && filtersActive && (
              <p className={`text-xs ${mutedText}`} aria-live="polite">
                {feed.total} of {counts.all} task{counts.all === 1 ? '' : 's'}
              </p>
            )}
            {feed.loaded && feed.total === 0 && filtersActive && (
              <EmptyState title="No tasks match these filters">
                <button type="button" className={btn} onClick={pt.clearFilters}>
                  Clear filters
                </button>
              </EmptyState>
            )}
            {!reorderable && visible.length > 1 && (
              <p className={`text-xs ${mutedText}`}>
                Clear the filters{pt.filters.archived ? ' and hide archived tasks' : ''} to move cards.
              </p>
            )}
            {feed.loaded && (feed.total > 0 || !filtersActive) && (
              <div className={feed.isPlaceholderData ? 'opacity-60' : ''}>
                <KanbanBoard
                  projectId={projectId}
                  tasks={visible}
                  taskIndex={pt.taskIndex}
                  disabled={!reorderable}
                  selectedId={pt.selection.selectedId}
                  archivable={pt.archivableCount}
                  onArchive={() => setConfirmArchive(true)}
                  totals={totals}
                  partial={partial}
                  onLoadMore={(status) => columns[status].fetchNextPage()}
                  columnEnd={(status) => (
                    <LoadMore
                      hasNextPage={columns[status].hasNextPage}
                      isFetchingNextPage={columns[status].isFetchingNextPage}
                      isFetching={columns[status].isFetching}
                      isError={columns[status].isFetchNextPageError}
                      onLoadMore={columns[status].fetchNextPage}
                    />
                  )}
                />
              </div>
            )}
          </div>
        )}

        <ArchiveDoneDialog
          projectId={projectId}
          count={pt.archivableCount}
          open={confirmArchive}
          onClose={() => setConfirmArchive(false)}
        />
      </div>
    </MilestoneNamesContext.Provider>
  );
}
