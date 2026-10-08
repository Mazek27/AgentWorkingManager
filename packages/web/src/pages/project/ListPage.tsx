import { useState } from 'react';
import { useMoveTask, useProjectActivity, useProjectQuestions } from '../../api/queries';
import { ActivityTimeline } from '../../components/ActivityTimeline';
import { ArchiveDoneDialog } from '../../components/ArchiveDoneDialog';
import { EmptyState, Loading } from '../../components/EmptyState';
import { LoadMore } from '../../components/LoadMore';
import { QuestionsBanner } from '../../components/QuestionsBanner';
import { useProjectLayout } from '../../components/shell/ProjectLayout';
import { SortableList } from '../../components/SortableList';
import { MilestoneNamesContext } from '../../components/TaskChips';
import { TaskFilterBar } from '../../components/TaskFilterBar';
import { TaskRow } from '../../components/TaskRow';
import { TrashList } from '../../components/TrashList';
import { Keycap } from '../../components/ui/Keycap';
import { useProjectTasks } from '../../hooks/useProjectTasks';
import { flattenActivity } from '../../lib/activityFeed';
import { btn, btnLink, card, divided, mutedText } from '../../lib/ui';

/** Footer shortcut: keycap(s) + what they do. */
function Shortcut({ keys, children }: { keys: string[]; children: string }) {
  return (
    <li className="flex items-center gap-1.5">
      {keys.map((k, i) => (
        <span key={k} className="flex items-center gap-1">
          {i > 0 && <span>/</span>}
          <Keycap>{k}</Keycap>
        </span>
      ))}
      <span>{children}</span>
    </li>
  );
}

/**
 * The List tab (`/projects/:id/list`, spec 3.10): the filter rows, the task rows (paged, infinite scroll; drag to
 * reorder when unfiltered),
 * the shortcut footer with "Archive done (N)" and the Activity aside. Hotkeys, URL filters, the trash view and
 * the keyboard selection come from `useProjectTasks`; the "New task" modal from the project layout. The open
 * questions show as the board's single-line banner (answers live on the task page and in the Inbox). The project
 * tools (Export / Templates / Milestones / GitHub import) stay on the Board's "More filters" until UI-A T11 moves
 * them to Settings.
 */
export function ListPage() {
  const { project, agents, openNewTask } = useProjectLayout();
  const projectId = project.id;
  const pt = useProjectTasks({ projectId, view: 'list', openNewTask });
  const { feed, list, visible, counts, filtersActive, reorderable, trash } = pt;
  const moveTask = useMoveTask(projectId);
  const questions = useProjectQuestions(projectId, 'open');
  const [confirmArchive, setConfirmArchive] = useState(false);
  // A drop that needs the unloaded rows (after the last loaded one): the next page loads, the user drops again.
  const [moveNotice, setMoveNotice] = useState('');
  const activity = useProjectActivity(projectId);

  return (
    <MilestoneNamesContext.Provider value={pt.milestoneNames}>
      <div className="flex flex-wrap items-start gap-6">
        <section aria-label="Tasks" className="flex min-w-0 flex-[3_1_520px] flex-col gap-3">
          <TaskFilterBar
            filters={pt.filters}
            counts={counts}
            agents={agents}
            milestones={pt.milestones.data ?? []}
            onChange={pt.changeFilters}
            trash={{ count: trash.count, open: trash.open, onToggle: trash.toggle }}
          />

          {!trash.open && <QuestionsBanner questions={questions.data ?? []} taskIndex={pt.taskIndex} />}

          {trash.open ? (
            <>
              {trash.query.isPending && <Loading />}
              {trash.query.error && <EmptyState title="Could not load the trash" description={trash.query.error.message} />}
              {trash.query.data && <TrashList projectId={projectId} trash={trash.query.data} />}
            </>
          ) : (
            <>
              {feed.isPending && <Loading />}
              {feed.error && <EmptyState title="Could not load tasks" description={feed.error.message} />}
              {feed.loaded && filtersActive && (
                <p className={`text-xs ${mutedText}`} aria-live="polite">
                  {feed.total} of {counts.all} task{counts.all === 1 ? '' : 's'}
                </p>
              )}
              {feed.loaded && feed.total === 0 && (
                filtersActive ? (
                  <EmptyState title="No tasks match these filters">
                    <button type="button" className={btn} onClick={pt.clearFilters}>
                      Clear filters
                    </button>
                  </EmptyState>
                ) : (
                  <EmptyState title="No tasks yet" description="Create a task, or let an agent add some." />
                )
              )}
              {moveTask.error && (
                <p className="text-sm text-red-text">Could not reorder: {moveTask.error.message}</p>
              )}
              {moveNotice && (
                <p className={`text-sm ${mutedText}`} role="status">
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
                  className={`${card} ${divided} overflow-hidden ${feed.isPlaceholderData ? 'opacity-60' : ''}`}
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
                    <TaskRow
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

              <footer className={`flex flex-wrap items-center justify-between gap-3 text-xs ${mutedText}`}>
                <ul className="flex flex-wrap items-center gap-4" aria-label="Keyboard shortcuts">
                  <Shortcut keys={['j', 'k']}>select</Shortcut>
                  <Shortcut keys={['o', 'Enter']}>open</Shortcut>
                  <Shortcut keys={['n']}>new task</Shortcut>
                  <Shortcut keys={['/']}>search</Shortcut>
                  <Shortcut keys={['t']}>timeline</Shortcut>
                  {visible.length > 1 && (
                    <li>
                      {reorderable
                        ? 'Drag a row to reorder'
                        : `Clear the filters${pt.filters.archived ? ' and hide archived tasks' : ''} to reorder`}
                    </li>
                  )}
                </ul>
                {pt.archivableCount > 0 && (
                  <button
                    type="button"
                    className={btn}
                    onClick={() => setConfirmArchive(true)}
                    title="Hide every done task from the list and from agents (reversible)"
                  >
                    Archive done ({pt.archivableCount})
                  </button>
                )}
              </footer>
            </>
          )}
        </section>

        <aside aria-labelledby="activity-heading" className="flex min-w-0 flex-[1_1_300px] flex-col gap-2.5">
          <h2 id="activity-heading" className="text-base font-semibold">
            Activity
          </h2>
          <div className={`${card} flex flex-col gap-3.5 p-4`}>
            {activity.isPending && <Loading />}
            {activity.error && <p className="text-sm text-red-text">{activity.error.message}</p>}
            {activity.data && (
              <ActivityTimeline activity={flattenActivity(activity.data.pages)} linkTasks taskTitles={pt.taskIndex} />
            )}
            {activity.hasNextPage && (
              <button
                type="button"
                className={`${btnLink} self-start`}
                disabled={activity.isFetchingNextPage}
                onClick={() => void activity.fetchNextPage({ cancelRefetch: false })}
              >
                {activity.isFetchingNextPage ? 'Loading...' : 'Earlier activity'}
              </button>
            )}
          </div>
        </aside>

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