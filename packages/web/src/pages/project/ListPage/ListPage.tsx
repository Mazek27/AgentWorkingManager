import { useState } from 'react';
import { useMoveTask, useProjectActivity, useProjectQuestions } from '@/api/queries';
import { ActivityTimeline } from '@/components/activity/ActivityTimeline';
import { ArchiveDoneDialog } from '@/components/tasks/ArchiveDoneDialog';
import { EmptyState } from '@/components/common/EmptyState';
import { Loading } from '@/components/common/Loading';
import { QuestionsBanner } from '@/components/questions/QuestionsBanner';
import { useProjectLayout } from '@/components/shell/ProjectLayout';
import { SortableList } from '@/components/common/SortableList';
import { MilestoneNamesContext } from '@/components/tasks/TaskChips';
import { TaskFilterBar } from '@/components/tasks/TaskFilterBar';
import { TaskListRow } from '@/components/tasks/TaskListRow';
import { TrashList } from '@/components/tasks/TrashList';
import { Keycap } from '@/components/ui/Keycap';
import { useProjectTasks } from '@/hooks/useProjectTasks';
import { ACTIVITY_PAGE, hasEarlierActivity, nextActivityLimit } from '@/lib/activityFeed';
import { btn, btnLink, card, divided, mutedText } from '@/lib/ui';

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
 * The List tab (`/projects/:id/list`, spec 3.10): the filter rows, the task rows (drag to reorder when unfiltered),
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
  const { filtered, visible, counts, filtersActive, reorderable, trash } = pt;
  const moveTask = useMoveTask(projectId);
  const questions = useProjectQuestions(projectId, 'open');
  const [confirmArchive, setConfirmArchive] = useState(false);
  const [activityLimit, setActivityLimit] = useState(ACTIVITY_PAGE);
  const activity = useProjectActivity(projectId, activityLimit);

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
              {filtered.isPending && <Loading />}
              {filtered.error && <EmptyState title="Could not load tasks" description={filtered.error.message} />}
              {filtered.data && filtersActive && (
                <p className={`text-xs ${mutedText}`} aria-live="polite">
                  {visible.length} of {counts.all} task{counts.all === 1 ? '' : 's'}
                </p>
              )}
              {filtered.data && visible.length === 0 && (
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
              {visible.length > 0 && (
                <SortableList
                  items={visible}
                  label="Task"
                  disabled={!reorderable}
                  as="ol"
                  itemAs="li"
                  className={`${card} ${divided} overflow-hidden ${filtered.isPlaceholderData ? 'opacity-60' : ''}`}
                  onMove={(id, beforeId) => moveTask.mutate({ id, beforeId })}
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
            {activity.data && <ActivityTimeline activity={activity.data} linkTasks taskTitles={pt.taskIndex} />}
            {activity.data && hasEarlierActivity(activity.data.length, activityLimit) && (
              <button
                type="button"
                className={`${btnLink} self-start`}
                disabled={activity.isPlaceholderData}
                onClick={() => setActivityLimit((l) => nextActivityLimit(l))}
              >
                {activity.isPlaceholderData ? 'Loading...' : 'Earlier activity'}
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