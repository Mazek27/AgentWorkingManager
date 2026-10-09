import { useMemo, useState, type ReactNode } from 'react';
import { DndContext, DragOverlay, type UniqueIdentifier } from '@dnd-kit/core';
import type { Status, TaskRef, TaskWithCounts } from '@awm/shared';
import { useMoveTask } from '@/api/queries';
import { KanbanColumn } from '@/components/board/KanbanColumn';
import { KanbanItem } from '@/components/board/KanbanItem';
import { MutationError } from '@/components/common/MutationError';
import { TaskCard } from '@/components/tasks/TaskCard';
import { groupByStatus } from '@/lib/board';
import type { WipStatus } from '@/lib/priority';
import { boardStatuses, statusLabel } from '@/lib/status';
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
 */
export function KanbanBoard({
  projectId,
  tasks,
  taskIndex,
  disabled,
  selectedId = null,
  archivable = 0,
  onArchive,
  totals,
  columnEnd,
  partial,
  onLoadMore,
  wip,
  statuses,
}: {
  projectId: string;
  tasks: TaskWithCounts[];
  taskIndex?: Map<string, TaskRef>;
  disabled: boolean;
  /** Keyboard-selected card (j / k / h / l on the project page). */
  selectedId?: string | null;
  /** Done tasks "Archive done" would archive now: the Done header shows "Archive N" (→ `onArchive`). */
  archivable?: number;
  onArchive?: () => void;
  /** Tasks per column over all pages (default: the loaded cards). */
  totals?: Partial<Record<Status, number>>;
  /** Rendered below a column's cards (the infinite-scroll sentinel). */
  columnEnd?: (status: Status) => ReactNode;
  /** Columns with more pages to load. */
  partial?: Partial<Record<Status, boolean>>;
  /** Loads a column's next page (a move needs the unloaded rest). */
  onLoadMore?: (status: Status) => void;
  /** Per-agent WIP for the In progress header chip (absent = the project's WIP limit is off). */
  wip?: WipStatus;
  /**
   * The columns shown, in board order (default: every status, In review only while a loaded task is in review);
   * the Board passes `boardStatuses(project.reviewRequired || tasks in review)` (CONTRACT "Review gate").
   */
  statuses?: readonly Status[];
}) {
  const move = useMoveTask(projectId);
  const [announcement, setAnnouncement] = useState('');
  const [notice, setNotice] = useState('');
  const byId = useMemo(() => new Map(tasks.map((t) => [t.id, t])), [tasks]);
  const grouped = useMemo(() => groupByStatus(tasks), [tasks]);
  const columns = statuses ?? boardStatuses(grouped.in_review.length > 0);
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

  return (
    <div ref={keys.boardRef}>
      <MutationError error={move.error} prefix="Could not move the task: " className="mb-2" />
      {notice && <p className="mb-2 text-sm text-muted">{notice}</p>}
      <p className="sr-only" aria-live="polite">
        {announcement}
      </p>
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
                footer={columnEnd?.(status)}
              >
                {ids.map((id) => (
                  <KanbanItem key={id} id={id} disabled={disabled} onKeyMove={(key) => keys.onKeyMove(id, key)}>
                    <TaskCard task={byId.get(id)!} taskIndex={taskIndex} variant="board" selected={id === selectedId} />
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
    </div>
  );
}
