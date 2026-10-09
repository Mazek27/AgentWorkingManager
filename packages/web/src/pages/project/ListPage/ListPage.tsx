import { useState } from 'react';
import { useMoveTask, useProjectQuestions } from '@/api/queries';
import { ProjectActivityPanel } from '@/components/activity/ProjectActivityPanel';
import { EmptyState } from '@/components/common/EmptyState';
import { LoadMore } from '@/components/common/LoadMore';
import { Loading } from '@/components/common/Loading';
import { MutationError } from '@/components/common/MutationError';
import { ShortcutsFooter } from '@/components/common/ShortcutsFooter';
import { SortableList } from '@/components/common/SortableList';
import { QuestionsBanner } from '@/components/questions/QuestionsBanner';
import { useProjectLayout } from '@/components/shell/ProjectLayout';
import { ArchiveDoneDialog } from '@/components/tasks/ArchiveDoneDialog';
import { FilteredSummary } from '@/components/tasks/FilteredSummary';
import { MilestoneNamesContext } from '@/components/tasks/TaskChips';
import { TaskFilterBar } from '@/components/tasks/TaskFilterBar';
import { TaskListRow } from '@/components/tasks/TaskListRow';
import { TrashView } from '@/components/tasks/TrashView';
import { Button } from '@/components/ui/Button';
import { ViewBar } from '@/components/views/ViewBar';
import { cardVariants } from '@/components/ui/Card';
import { Tip } from '@/components/ui/Tooltip';
import { useDisclosure } from '@/hooks/useDisclosure';
import { useProjectTasks } from '@/hooks/useProjectTasks';
import { reorderHint } from '@/lib/projectTasks';
import { LIST_SHORTCUTS } from '@/lib/shortcuts';
import { cn } from '@/lib/utils';

/**
 * The List tab (`/projects/:id/list`, spec 3.10): the filter rows, the task rows (paged, infinite scroll; drag to
 * reorder when unfiltered),
 * the shortcut footer with "Archive done (N)" and the Activity aside (`ProjectActivityPanel`). Hotkeys, URL
 * filters, the trash view and the keyboard selection come from `useProjectTasks`; the "New task" modal from the
 * project layout. The open questions show as the board's single-line banner (answers live on the task page and in
 * the Inbox).
 */
export function ListPage() {
  const { project, agents, openNewTask } = useProjectLayout();
  const projectId = project.id;
  const pt = useProjectTasks({ projectId, view: 'list', openNewTask });
  const { feed, list, visible, counts, filtersActive, reorderable, trash } = pt;
  const moveTask = useMoveTask(projectId);
  const questions = useProjectQuestions(projectId, 'open');
  const archive = useDisclosure();
  // A drop that needs the unloaded rows (after the last loaded one): the next page loads, the user drops again.
  const [moveNotice, setMoveNotice] = useState('');

  return (
    <MilestoneNamesContext.Provider value={pt.milestoneNames}>
      <div className="flex flex-wrap items-start gap-6">
        <section aria-label="Tasks" className="flex min-w-0 flex-[3_1_520px] flex-col gap-3">
          <ViewBar projectId={projectId} tab="list" />
          <TaskFilterBar
            filters={pt.filters}
            counts={counts}
            agents={agents}
            milestones={pt.milestones.data ?? []}
            labels={pt.labels.data ?? []}
            onChange={pt.changeFilters}
            showReview={project.reviewRequired}
            trash={{ count: trash.count, open: trash.open, onToggle: trash.toggle }}
          />

          {!trash.open && <QuestionsBanner questions={questions.data ?? []} taskIndex={pt.taskIndex} />}

          {trash.open ? (
            <TrashView projectId={projectId} query={trash.query} />
          ) : (
            <>
              {feed.isPending && <Loading />}
              {feed.error && <EmptyState title="Could not load tasks" description={feed.error.message} />}
              {feed.loaded && (
                <FilteredSummary active={filtersActive} shown={feed.total} total={counts.all} onClear={pt.clearFilters} />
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
                <SortableList
                  items={visible}
                  label="Task"
                  disabled={!reorderable}
                  as="ol"
                  itemAs="li"
                  className={cardVariants({
                    className: cn('divide-y divide-divider overflow-hidden', feed.isPlaceholderData && 'opacity-60'),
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
                      selected={t.id === pt.selection.selectedId}
                      reorderable={reorderable}
                    />
                  )}
                </SortableList>
              )}
              <LoadMore
                hasNextPage={list.hasNextPage}
                isFetchingNextPage={list.isFetchingNextPage}
                isFetching={list.isFetching}
                isError={list.isFetchNextPageError}
                onLoadMore={list.fetchNextPage}
              />

              <footer className="flex flex-wrap items-center justify-between gap-3 text-xs text-muted">
                <ShortcutsFooter shortcuts={LIST_SHORTCUTS} className="items-center gap-4">
                  {visible.length > 1 && (
                    <li>
                      {reorderable ? 'Drag a row to reorder' : reorderHint(pt.filters, filtersActive)}
                    </li>
                  )}
                </ShortcutsFooter>
                {pt.archivableCount > 0 && (
                  <Tip content="Hide every done task from the list and from agents (reversible)">
                    <Button onClick={archive.onOpen}>Archive done ({pt.archivableCount})</Button>
                  </Tip>
                )}
              </footer>
            </>
          )}
        </section>

        <ProjectActivityPanel projectId={projectId} taskTitles={pt.taskIndex} />

        <ArchiveDoneDialog projectId={projectId} count={pt.archivableCount} {...archive.dialogProps} />
      </div>
    </MilestoneNamesContext.Provider>
  );
}
