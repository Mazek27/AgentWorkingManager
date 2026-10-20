import type { BoardGrouping, Status, TaskCard as TaskCardItem, TaskRef, WorkerCurrentRun } from '@awm/shared';
import { DndContext, DragOverlay, type UniqueIdentifier } from '@dnd-kit/core';
import { type ReactNode, useMemo, useState } from 'react';
import { useMoveTask } from '@/api/queries';
import { KanbanColumn } from '@/components/board/KanbanColumn';
import { KanbanItem } from '@/components/board/KanbanItem';
import { KanbanSwimlanes } from '@/components/board/KanbanSwimlanes';
import { MutationError } from '@/components/common/MutationError';
import { TaskCard } from '@/components/tasks/TaskCard';
import { Button } from '@/components/ui/Button';
import { Icon } from '@/components/ui/Icon';
import { type ArrowKey, groupByStatus } from '@/lib/tasks/board';
import type { WipStatus } from '@/lib/tasks/priority';
import { boardStatuses, statusLabel } from '@/lib/tasks/status';
import type { LaneContext, LaneIndexEntry } from '@/lib/tasks/swimlanes';
import type { NeedMore, SubmitMove } from './dnd';
import { useBoardDrag } from './useBoardDrag';
import { useKeyboardMove } from './useKeyboardMove';

/**
 * Kanban board of a project: columns todo / in progress / blocked / (in review) / done in the server order of `tasks`, laid out
 * on the page canvas (`auto-fit minmax(240px)`, spec 3.1). Dragging a card (by its handle; pointer, touch, or
 * Space + arrows; `useBoardDrag`) to another column changes its status, within a column it reorders; Alt+Arrow on
 * a focused card (`useKeyboardMove`) moves it to the adjacent column (Left/Right) or one place up/down. Moves go
 * through `POST /api/tasks/:id/move` with an optimistic update (rolled back on error). `disabled` (filters active)
 * shows the cards without handles.
 * With paged columns `tasks` holds the loaded cards only: `totals` gives the header counts and `columnEnd` the
 * column's "load more" footer. Moves use the loaded neighbours only: in a column with more pages (`partial`) a move
 * that would need the unloaded rest (a drop or Alt+Down at its loaded end) loads the next page (`onLoadMore`) and
 * asks to try again instead of sending the card to the column's real end.
 * With `group` other than `none` the same columns are laid out as swimlane rows (`KanbanSwimlanes`): a drop there
 * sets the row's value and the status with one PATCH, Alt+Left/Right still move the status, nothing reorders.
 */
export function KanbanBoard({
  projectId,
  tasks,
  taskIndex,
  disabled,
  archivable = 0,
  onArchive,
  totals,
  columnEnd,
  partial,
  laneIndex,
  onLoadMore,
  wip,
  statuses,
  hidden = [],
  onHide,
  onShow,
  group = 'none',
  agents,
  labels,
  milestones,
  fields,
  sprints,
  workerRuns,
  mobileColumn,
}: {
  projectId: string;
  /** Swimlane rows (`?group=`, a built-in group or `field:<fieldId>`); `none` = the flat board. */
  group?: BoardGrouping;
  /** Lane titles and order of the swimlane rows (agents / labels / milestones / custom fields of the project). */
  agents?: LaneContext['agents'];
  labels?: NonNullable<LaneContext['labels']>;
  milestones?: LaneContext['milestones'];
  fields?: LaneContext['fields'];
  sprints?: LaneContext['sprints'];
  tasks: TaskCardItem[];
  /** Open worker run per task id (`runsByTask`): the card shows its phase chip. */
  workerRuns?: ReadonlyMap<string, WorkerCurrentRun>;
  taskIndex?: Map<string, TaskRef>;
  disabled: boolean;
  /** Done tasks "Archive done" would archive now: the Done header shows "Archive N" (→ `onArchive`). */
  archivable?: number;
  onArchive?: () => void;
  /** Tasks per column over all pages (default: the loaded cards). */
  totals?: Partial<Record<Status, number>>;
  /** Rendered below a column's cards (the infinite-scroll sentinel). */
  columnEnd?: (status: Status) => ReactNode;
  /** Columns with more pages to load. */
  partial?: Partial<Record<Status, boolean>>;
  /** Swimlanes only: the unfiltered task index for exact row counts (absent = loaded counts). */
  laneIndex?: readonly LaneIndexEntry[];
  /** Loads a column's next page (a move needs the unloaded rest). */
  onLoadMore?: (status: Status) => void;
  /** Per-agent WIP for the In progress header chip (absent = the project's WIP limit is off). */
  wip?: WipStatus;
  /**
   * The columns shown, in board order (default: every status, In review only while a loaded task is in review);
   * the Board passes `boardStatuses(project.reviewRequired || tasks in review)` (CONTRACT "Review gate").
   */
  statuses?: readonly Status[];
  /** Columns the user hid: not rendered, listed above the grid with a button to show them again (`onShow`). Cards stay draggable between the visible ones. */
  hidden?: readonly Status[];
  /** Hides a column (the eye-off button of its header). */
  onHide?: (status: Status) => void;
  onShow?: (status: Status) => void;
  /** The one column the phone board shows below `md` (the others get `max-md:hidden`); absent = every column stacks. */
  mobileColumn?: Status;
}) {
  const move = useMoveTask(projectId);
  const [announcement, setAnnouncement] = useState('');
  const [notice, setNotice] = useState('');
  const byId = useMemo(() => new Map(tasks.map((t) => [t.id, t])), [tasks]);
  const grouped = useMemo(() => groupByStatus(tasks), [tasks]);
  const allColumns = statuses ?? boardStatuses(grouped.in_review.length > 0);
  const columns = allColumns.filter((s) => !hidden.includes(s));
  const hiddenColumns = allColumns.filter((s) => hidden.includes(s));
  const titleOf = (id: UniqueIdentifier) => byId.get(String(id))?.title ?? 'task';
  const isPartial = (s: Status) => !!partial?.[s];
  const submit: SubmitMove = (m, onSettled) => {
    setNotice('');
    move.mutate(m, { onSettled });
  };
  const needMore: NeedMore = (s, title, what) => {
    onLoadMore?.(s);
    const text = `Loading more ${statusLabel(s)} tasks; ${what} "${title}" again once they appear.`;
    setNotice(text);
    setAnnouncement(text);
  };

  const drag = useBoardDrag({ tasks, grouped, titleOf, submit, onStart: move.reset, isPartial, onNeedMore: needMore });
  const keys = useKeyboardMove({
    grouped,
    dragging: drag.dragging,
    titleOf,
    submit,
    onStart: move.reset,
    announce: setAnnouncement,
    isPartial,
    onNeedMore: needMore,
    order: columns,
  });
  const activeTask = drag.activeId ? byId.get(drag.activeId) : undefined;
  // Grouped view: Alt+Left/Right still move the status (same row); there is no reordering inside a cell.
  const groupedKeyMove = (id: string, key: ArrowKey) => {
    if (key === 'ArrowUp' || key === 'ArrowDown') setAnnouncement('Reordering is not available in grouped view.');
    else keys.onKeyMove(id, key);
  };
  const announceDrop = (text: string, showNotice = false) => {
    setAnnouncement(text);
    setNotice(showNotice ? text : '');
  };

  return (
    <div ref={keys.boardRef}>
      <MutationError error={move.error} prefix="Could not move the task: " className="mb-2" />
      {notice && <p className="mb-2 text-sm text-muted">{notice}</p>}
      <p className="sr-only" aria-live="polite">
        {announcement}
      </p>
      {hiddenColumns.length > 0 && (
        <div className="mb-2 flex flex-wrap items-center gap-2 text-sm text-muted" data-hidden-columns>
          <span>Hidden:</span>
          {hiddenColumns.map((s) => (
            <Button key={s} size="sm" onClick={() => onShow?.(s)} aria-label={`Show ${statusLabel(s)} column`}>
              <Icon name="eye" />
              {statusLabel(s)} ({totals?.[s] ?? grouped[s].length})
            </Button>
          ))}
        </div>
      )}
      {group !== 'none' ? (
        <KanbanSwimlanes
          projectId={projectId}
          group={group}
          tasks={tasks}
          workerRuns={workerRuns}
          taskIndex={taskIndex}
          agents={agents}
          labels={labels}
          milestones={milestones}
          fields={fields}
          sprints={sprints}
          columns={columns}
          mobileColumn={mobileColumn}
          totals={totals}
          partial={partial}
          laneIndex={laneIndex}
          columnEnd={columnEnd}
          wip={wip}
          archivable={archivable}
          onArchive={onArchive}
          onHide={onHide}
          onKeyMove={disabled ? undefined : groupedKeyMove}
          announce={announceDrop}
        />
      ) : (
        <DndContext {...drag.dndProps}>
          <div className="grid items-start gap-3.5 [grid-template-columns:repeat(auto-fit,minmax(min(240px,100%),1fr))]">
            {columns.map((status) => {
              const ids = drag.columns[status].filter((id) => byId.has(id));
              return (
                <KanbanColumn
                  key={status}
                  status={status}
                  ids={ids}
                  count={totals?.[status] ?? ids.length}
                  highlight={drag.activeColumn === status}
                  disabled={disabled}
                  archivable={status === 'done' ? archivable : 0}
                  onArchive={onArchive}
                  wip={status === 'in_progress' ? wip : undefined}
                  onHide={onHide ? () => onHide(status) : undefined}
                  footer={columnEnd?.(status)}
                  className={
                    mobileColumn && (status === mobileColumn ? 'max-md:bg-transparent max-md:p-0' : 'max-md:hidden')
                  }
                >
                  {ids.map((id) => (
                    <KanbanItem
                      key={id}
                      id={id}
                      disabled={disabled}
                      onKeyMove={(key) => keys.onKeyMove(id, key)}
                      workerRun={workerRuns?.get(id)}
                    >
                      <TaskCard task={byId.get(id)!} taskIndex={taskIndex} variant="board" />
                    </KanbanItem>
                  ))}
                </KanbanColumn>
              );
            })}
          </div>
          <DragOverlay>
            {activeTask && (
              <div className="rounded-board shadow-lg">
                <TaskCard task={activeTask} taskIndex={taskIndex} variant="board" />
              </div>
            )}
          </DragOverlay>
        </DndContext>
      )}
    </div>
  );
}
