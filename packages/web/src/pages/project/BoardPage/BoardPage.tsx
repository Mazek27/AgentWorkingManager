import { useMemo } from 'react';
import { useSearchParams } from 'react-router';
import { useProjectQuestions, useSprints, useWorkers } from '@/api/queries';
import { BoardFilters } from '@/components/board/BoardFilters';
import { KanbanBoard } from '@/components/board/KanbanBoard';
import { MobileColumnSwitcher } from '@/components/board/MobileColumnSwitcher';
import { EmptyState } from '@/components/common/EmptyState';
import { LoadMore } from '@/components/common/LoadMore';
import { RowsSkeleton } from '@/components/common/RowsSkeleton';
import { QuestionsBanner } from '@/components/questions/QuestionsBanner';
import { useProjectLayout } from '@/components/shell/ProjectLayout';
import { ArchiveDoneDialog } from '@/components/tasks/ArchiveDoneDialog';
import { FilteredSummary } from '@/components/tasks/FilteredSummary';
import { useFilterChips } from '@/components/tasks/FilterMenu';
import { FieldDefsContext, MilestoneNamesContext, NO_FIELDS, ProjectGatesContext } from '@/components/tasks/TaskChips';
import { TrashView } from '@/components/tasks/TrashView';
import { TimeTravelView } from '@/components/timeTravel/TimeTravelView';
import { ViewBar } from '@/components/views/ViewBar';
import { useBoardGroupPref } from '@/hooks/useBoardGroupPref';
import { useDisclosure } from '@/hooks/useDisclosure';
import { useHiddenColumns } from '@/hooks/useHiddenColumns';
import { useMobileColumn } from '@/hooks/useMobileColumn';
import { useProjectTasks } from '@/hooks/useProjectTasks';
import { wipStatus } from '@/lib/tasks/priority';
import { boardStatuses, showReviewColumn } from '@/lib/tasks/status';
import type { FilterChange } from '@/lib/tasks/taskFilters';
import { parseAt } from '@/lib/tasks/timeTravel';
import { runsByTask } from '@/lib/workers/workers';

/**
 * The Board tab (`/projects/:id`, spec 3.1): search + agent filter in the tab bar (more filters behind a
 * disclosure), the single-line questions banner, then the kanban columns, each paged (infinite scroll at its end).
 * URL filters and the trash view come from `useProjectTasks`; the "New task" modal from the project layout. With `?at=<ISO time>` it shows the board at that moment instead, read only
 * (`TimeTravelView`, CONTRACT "Time travel").
 */
export function BoardPage() {
  const { project } = useProjectLayout();
  const [params, setParams] = useSearchParams();
  const at = parseAt(params.get('at'));
  if (at) {
    const exit = () =>
      setParams((prev) => {
        const next = new URLSearchParams(prev);
        next.delete('at');
        return next;
      });
    return <TimeTravelView projectId={project.id} at={at} onExit={exit} />;
  }
  return <LiveBoard />;
}

/** The live, editable board. */
function LiveBoard() {
  const { project, agents } = useProjectLayout();
  const projectId = project.id;
  const pt = useProjectTasks({ projectId, view: 'board', reviewRequired: project.reviewRequired });
  const { feed, columns, visible, counts, filtersActive, reorderable, trash } = pt;
  const totals = useMemo(
    () => ({
      todo: columns.todo.total,
      in_progress: columns.in_progress.total,
      in_review: columns.in_review.total,
      blocked: columns.blocked.total,
      done: columns.done.total,
    }),
    [columns.todo.total, columns.in_progress.total, columns.in_review.total, columns.blocked.total, columns.done.total],
  );
  const partial = {
    todo: columns.todo.hasNextPage,
    in_progress: columns.in_progress.hasNextPage,
    in_review: columns.in_review.hasNextPage,
    blocked: columns.blocked.hasNextPage,
    done: columns.done.hasNextPage,
  };
  // The In review column shows with the review gate, or while tasks are still in review (CONTRACT "Review gate").
  const statuses = boardStatuses(
    showReviewColumn(project.reviewRequired, Math.max(columns.in_review.total, counts.in_review)),
  );
  const sprints = useSprints(projectId);
  const questions = useProjectQuestions(projectId, 'open');
  // Open `awm worker` runs by task id: the board cards show their phase chip (CONTRACT "Workers").
  const workers = useWorkers({ projectId });
  const workerRuns = useMemo(() => runsByTask(workers.data), [workers.data]);
  const archive = useDisclosure();
  const columnsPref = useHiddenColumns(projectId);
  // The phone board shows one column at a time (`?column=`, auto-picked while absent).
  const [mobileColumn, setMobileColumn] = useMobileColumn(statuses, columnsPref.hidden, totals);
  // The chosen grouping is remembered per browser and restored on a bare Board entry (useDefaultViewRedirect).
  const groupPref = useBoardGroupPref(projectId);
  const changeFilters: FilterChange = (patch, opts) => {
    if (patch.group) groupPref.save(patch.group);
    pt.changeFilters(patch, opts);
  };
  const filterProps = {
    filters: pt.filters,
    counts,
    agents,
    milestones: pt.milestones.data,
    sprints: sprints.data,
    labels: pt.labels.data,
    appTypes: pt.appTypes.data,
    fields: pt.fields.data,
    epics: pt.epics,
    onChange: changeFilters,
  };
  const filterChips = useFilterChips({ ...filterProps, hideStatus: true }, changeFilters);
  // Per-agent WIP for the In progress header (CONTRACT "Priority and WIP limit"); undefined while the limit is off.
  const wip = useMemo(
    () => wipStatus(pt.index.data?.tasks, agents, project.wipLimit),
    [pt.index.data, agents, project.wipLimit],
  );

  return (
    <MilestoneNamesContext.Provider value={pt.milestoneNames}>
      <FieldDefsContext.Provider value={pt.fields.data ?? NO_FIELDS}>
        <ProjectGatesContext.Provider value={project.gates ?? null}>
          <div className="flex flex-col gap-[18px] max-md:pb-16">
            <div className="-mt-1.5">
              <ViewBar projectId={projectId} tab="board" />
            </div>
            <BoardFilters {...filterProps} trash={{ count: trash.count, open: trash.open, onToggle: trash.toggle }} />

            {!trash.open && <QuestionsBanner questions={questions.data ?? []} taskIndex={pt.taskIndex} />}

            {trash.open ? (
              <div>
                <TrashView projectId={projectId} query={trash.query} />
              </div>
            ) : (
              <div className="flex flex-col gap-2">
                {(feed.isPending || (feed.loaded && pt.fieldGroupPending)) && <RowsSkeleton rows={5} />}
                {feed.error && <EmptyState title="Could not load tasks" description={feed.error.message} />}
                {feed.loaded && (
                  <FilteredSummary
                    active={filtersActive}
                    shown={feed.total}
                    total={counts.all}
                    onClear={pt.clearFilters}
                    chips={filterChips.chips}
                    onRemoveChip={filterChips.remove}
                  />
                )}
                {!reorderable && visible.length > 1 && pt.filters.group === 'none' && (
                  <p className="text-xs text-muted">
                    Clear the filters{pt.filters.archived ? ' and hide archived tasks' : ''} to move cards.
                  </p>
                )}
                {feed.loaded && !pt.fieldGroupPending && (feed.total > 0 || !filtersActive) && (
                  <div className={feed.isPlaceholderData ? 'opacity-60' : undefined}>
                    <KanbanBoard
                      projectId={projectId}
                      tasks={visible}
                      taskIndex={pt.taskIndex}
                      workerRuns={workerRuns}
                      disabled={!reorderable}
                      archivable={pt.archivableCount}
                      onArchive={archive.onOpen}
                      totals={totals}
                      partial={partial}
                      laneIndex={pt.filtersActive ? undefined : pt.index.data?.tasks}
                      statuses={statuses}
                      hidden={columnsPref.hidden}
                      mobileColumn={mobileColumn}
                      onHide={columnsPref.hide}
                      onShow={columnsPref.show}
                      onLoadMore={(status) => columns[status].fetchNextPage()}
                      wip={wip}
                      group={pt.filters.group}
                      agents={agents}
                      labels={pt.labels.data}
                      milestones={pt.milestones.data}
                      fields={pt.fields.data}
                      sprints={sprints.data}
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

            {!trash.open && feed.loaded && !pt.fieldGroupPending && (feed.total > 0 || !filtersActive) && (
              <MobileColumnSwitcher
                statuses={statuses}
                hidden={columnsPref.hidden}
                totals={totals}
                value={mobileColumn}
                onChange={setMobileColumn}
              />
            )}

            <ArchiveDoneDialog projectId={projectId} count={pt.archivableCount} {...archive.dialogProps} />
          </div>
        </ProjectGatesContext.Provider>
      </FieldDefsContext.Provider>
    </MilestoneNamesContext.Provider>
  );
}
