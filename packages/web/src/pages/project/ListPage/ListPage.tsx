import { useState } from 'react';
import { useMoveTask, useProjectQuestions, useSprints } from '@/api/queries';
import { ProjectActivityPanel } from '@/components/activity/ProjectActivityPanel';
import { EmptyState } from '@/components/common/EmptyState';
import { LoadMore } from '@/components/common/LoadMore';
import { MutationError } from '@/components/common/MutationError';
import { RowsSkeleton } from '@/components/common/RowsSkeleton';
import { SortableList } from '@/components/common/SortableList';
import { QuestionsBanner } from '@/components/questions/QuestionsBanner';
import { useProjectLayout } from '@/components/shell/ProjectLayout';
import { ArchiveDoneDialog } from '@/components/tasks/ArchiveDoneDialog';
import { BulkActionBar } from '@/components/tasks/BulkActionBar';
import { FilteredSummary } from '@/components/tasks/FilteredSummary';
import { useFilterChips } from '@/components/tasks/FilterMenu';
import { ListToolbar } from '@/components/tasks/ListToolbar';
import { FieldDefsContext, MilestoneNamesContext, NO_FIELDS, ProjectGatesContext } from '@/components/tasks/TaskChips';
import { TaskListRow } from '@/components/tasks/TaskListRow';
import { TrashView } from '@/components/tasks/TrashView';
import { Button } from '@/components/ui/Button';
import { cardVariants } from '@/components/ui/Card';
import { Checkbox } from '@/components/ui/Checkbox';
import { Tip } from '@/components/ui/Tooltip';
import { ViewBar } from '@/components/views/ViewBar';
import { useDisclosure } from '@/hooks/useDisclosure';
import { useProjectTasks } from '@/hooks/useProjectTasks';
import { writeListSort } from '@/lib/tasks/listSortPref';
import { reorderHint } from '@/lib/tasks/projectTasks';
import { clickRow, EMPTY_SELECTION, selectAllState, toggleAll, visibleSelection } from '@/lib/tasks/selection';
import type { FilterChange } from '@/lib/tasks/taskFilters';
import { cn } from '@/lib/utils';

/**
 * The List tab (`/projects/:id/list`, spec 3.10): the filter rows, the task rows (paged, infinite scroll; drag to
 * reorder when unfiltered),
 * the footer with the reorder hint and "Archive done (N)", and the Activity aside (`ProjectActivityPanel`). URL
 * filters and the trash view come from `useProjectTasks`; the "New task" modal from the
 * project layout. The open questions show as the board's single-line banner (answers live on the task page and in
 * the Inbox). Row checkboxes (Shift+click for a range, the header one for every loaded row) select tasks for the
 * sticky `BulkActionBar`; only visible rows take part.
 */
export function ListPage() {
  const { project, agents } = useProjectLayout();
  const projectId = project.id;
  const pt = useProjectTasks({ projectId, view: 'list' });
  const { feed, list, visible, counts, filtersActive, reorderable, trash } = pt;
  const moveTask = useMoveTask(projectId);
  const questions = useProjectQuestions(projectId, 'open');
  const sprints = useSprints(projectId);
  const archive = useDisclosure();
  // A drop that needs the unloaded rows (after the last loaded one): the next page loads, the user drops again.
  const [moveNotice, setMoveNotice] = useState('');
  const [selection, setSelection] = useState(EMPTY_SELECTION);
  const order = visible.map((t) => t.id);
  const selectedIds = new Set(visibleSelection(selection, order));
  const selectedTasks = visible.filter((t) => selectedIds.has(t.id));
  const allState = selectAllState(selection, order);

  // The chosen sort is remembered per browser and restored on a bare List entry (useDefaultViewRedirect).
  const changeFilters: FilterChange = (patch, opts) => {
    if (patch.sort) writeListSort(projectId, patch.sort);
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
    showReview: project.reviewRequired,
    onChange: changeFilters,
  };
  const filterChips = useFilterChips(filterProps, changeFilters);

  return (
    <MilestoneNamesContext.Provider value={pt.milestoneNames}>
      <FieldDefsContext.Provider value={pt.fields.data ?? NO_FIELDS}>
        <ProjectGatesContext.Provider value={project.gates ?? null}>
          <div className="flex flex-wrap items-start gap-6">
            <section aria-label="Tasks" className="flex min-w-0 flex-[3_1_520px] flex-col gap-3">
              <ViewBar projectId={projectId} tab="list" />
              <ListToolbar {...filterProps} trash={{ count: trash.count, open: trash.open, onToggle: trash.toggle }} />

              {!trash.open && <QuestionsBanner questions={questions.data ?? []} taskIndex={pt.taskIndex} />}

              {trash.open ? (
                <TrashView projectId={projectId} query={trash.query} />
              ) : (
                <>
                  {feed.isPending && <RowsSkeleton rows={6} />}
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
                  {feed.loaded && feed.total === 0 && !filtersActive && (
                    <EmptyState title="No tasks yet" description="Create a task, or let an agent add some." />
                  )}
                  <MutationError error={moveTask.error} prefix="Could not reorder: " />
                  {moveNotice && (
                    <p className="text-sm text-muted" role="status">
                      {moveNotice}
                    </p>
                  )}
                  {visible.length > 0 && (
                    <div className="flex items-center gap-2.5 px-1 py-0.5 text-[13px] text-fg-body">
                      <Checkbox
                        checked={allState}
                        aria-label={
                          allState === true ? 'Clear the selection' : `Select all ${visible.length} loaded tasks`
                        }
                        onClick={() => setSelection((sel) => toggleAll(sel, order))}
                      />
                      <span aria-hidden="true">
                        {selectedTasks.length > 0
                          ? `${selectedTasks.length} of ${visible.length} selected`
                          : 'Select all'}
                      </span>
                    </div>
                  )}
                  {visible.length > 0 && (
                    <SortableList
                      items={visible}
                      label="Task"
                      disabled={!reorderable}
                      as="ol"
                      itemAs="li"
                      className={cardVariants({
                        className: cn(
                          'divide-y divide-divider overflow-hidden',
                          feed.isPlaceholderData && 'opacity-60',
                        ),
                      })}
                      complete={!list.hasNextPage}
                      onNeedMore={() => {
                        list.fetchNextPage();
                        setMoveNotice('Loading more tasks; drop the row again once they appear.');
                      }}
                      onMove={(id, beforeId) => {
                        setMoveNotice('');
                        moveTask.mutate({ id, beforeId });
                      }}
                    >
                      {(t) => (
                        <TaskListRow
                          task={t}
                          taskIndex={pt.taskIndex}
                          reorderable={reorderable}
                          reorderHint={reorderHint(pt.filters, filtersActive)}
                          selection={{
                            selected: selectedIds.has(t.id),
                            onToggle: (shift) => setSelection((sel) => clickRow(sel, order, t.id, shift)),
                          }}
                        />
                      )}
                    </SortableList>
                  )}
                  {selectedTasks.length > 0 && (
                    <BulkActionBar
                      projectId={projectId}
                      tasks={selectedTasks}
                      agents={agents}
                      milestones={pt.milestones.data ?? []}
                      sprints={sprints.data ?? []}
                      labels={pt.labels.data ?? []}
                      epics={pt.epics}
                      fields={pt.fields.data ?? NO_FIELDS}
                      showReview={project.reviewRequired}
                      onClear={() => setSelection(EMPTY_SELECTION)}
                    />
                  )}
                  <LoadMore
                    hasNextPage={list.hasNextPage}
                    isFetchingNextPage={list.isFetchingNextPage}
                    isFetching={list.isFetching}
                    isError={list.isFetchNextPageError}
                    onLoadMore={list.fetchNextPage}
                  />

                  <footer className="flex flex-wrap items-center justify-between gap-3 text-xs text-muted">
                    <p>
                      {visible.length > 1 &&
                        (reorderable ? 'Drag a row to reorder' : reorderHint(pt.filters, filtersActive))}
                    </p>
                    {pt.archivableCount > 0 && (
                      <Tip content="Hide every done task from the list and from agents (reversible)">
                        <Button onClick={archive.onOpen}>Archive done ({pt.archivableCount})</Button>
                      </Tip>
                    )}
                  </footer>
                </>
              )}
            </section>

            <ProjectActivityPanel
              projectId={projectId}
              taskTitles={pt.taskIndex}
              className="flex-1 min-w-[300px] lg:max-w-[300px]"
            />

            <ArchiveDoneDialog projectId={projectId} count={pt.archivableCount} {...archive.dialogProps} />
          </div>
        </ProjectGatesContext.Provider>
      </FieldDefsContext.Provider>
    </MilestoneNamesContext.Provider>
  );
}
