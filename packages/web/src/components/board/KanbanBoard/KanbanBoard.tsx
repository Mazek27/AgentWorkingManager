import { useMemo } from 'react';
import { DndContext, DragOverlay, type UniqueIdentifier } from '@dnd-kit/core';
import type { TaskRef, TaskWithCounts } from '@awm/shared';
import { useMoveTask } from '@/api/queries';
import { KanbanColumn } from '@/components/board/KanbanColumn';
import { KanbanItem } from '@/components/board/KanbanItem';
import { MutationError } from '@/components/common/MutationError';
import { TaskCard } from '@/components/tasks/TaskCard';
import { groupByStatus } from '@/lib/board';
import { STATUS_ORDER } from '@/lib/status';
import type { SubmitMove } from './dnd';
import { useBoardDrag } from './useBoardDrag';
import { useKeyboardMove } from './useKeyboardMove';

/**
 * Kanban board of a project: columns todo / in progress / blocked / done in the server order of `tasks`, laid out
 * on the page canvas (`auto-fit minmax(240px)`, spec 3.1). Dragging a card (by its handle; pointer, touch, or
 * Space + arrows; `useBoardDrag`) to another column changes its status, within a column it reorders; Alt+Arrow on
 * a focused card (`useKeyboardMove`) moves it to the adjacent column (Left/Right) or one place up/down. Moves go
 * through `POST /api/tasks/:id/move` with an optimistic update (rolled back on error). `disabled` (filters active)
 * shows the cards without handles.
 */
export function KanbanBoard({
  projectId,
  tasks,
  taskIndex,
  disabled,
  selectedId = null,
  archivable = 0,
  onArchive,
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
}) {
  const move = useMoveTask(projectId);
  const byId = useMemo(() => new Map(tasks.map((t) => [t.id, t])), [tasks]);
  const grouped = useMemo(() => groupByStatus(tasks), [tasks]);
  const titleOf = (id: UniqueIdentifier) => byId.get(String(id))?.title ?? 'task';
  const submit: SubmitMove = (id, m, onSettled) => move.mutate({ id, ...m }, { onSettled });

  const drag = useBoardDrag({ tasks, grouped, titleOf, submit, onStart: move.reset });
  const keys = useKeyboardMove({ grouped, dragging: drag.dragging, titleOf, submit, onStart: move.reset });
  const activeTask = drag.activeId ? byId.get(drag.activeId) : undefined;

  return (
    <div ref={keys.boardRef}>
      <MutationError error={move.error} prefix="Could not move the task: " className="mb-2" />
      <p className="sr-only" aria-live="polite">
        {keys.announcement}
      </p>
      <DndContext {...drag.dndProps}>
        <div className="grid items-start gap-3.5 [grid-template-columns:repeat(auto-fit,minmax(min(240px,100%),1fr))]">
          {STATUS_ORDER.map((status) => {
            const ids = drag.columns[status].filter((id) => byId.has(id));
            return (
              <KanbanColumn
                key={status}
                status={status}
                ids={ids}
                count={ids.length}
                highlight={drag.activeColumn === status}
                disabled={disabled}
                archivable={status === 'done' ? archivable : 0}
                onArchive={onArchive}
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
