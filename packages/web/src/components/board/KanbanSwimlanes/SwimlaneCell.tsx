import type { Status, WorkerCurrentRun } from '@awm/shared';
import { useDraggable, useDroppable } from '@dnd-kit/core';
import type { KeyboardEvent, ReactNode } from 'react';
import { DragHandleProvider } from '@/components/common/DragHandle';
import { Dot } from '@/components/ui/Dot';
import { CardWorkerChip } from '@/components/workers/CardWorkerChip';
import type { ArrowKey } from '@/lib/tasks/board';
import { STATUS_STYLE, statusLabel } from '@/lib/tasks/status';
import { cn } from '@/lib/utils';

/**
 * One cell of a swimlane row (a status column inside the row): a dnd-kit drop target with id `id`
 * (`cellId(status, laneKey)`). Below `md` the cells stack, so each one shows its status caption and count.
 * While a card is dragged over it the cell gets the accent outline; `refused` (dropping here makes no sense) dims it
 * and shows the reason instead (a drop there is refused with that reason).
 */
export function SwimlaneCell({
  id,
  status,
  laneKey,
  count,
  dragging = false,
  refused,
  className,
  children,
}: {
  id: string;
  status: Status;
  laneKey: string;
  count: number;
  /** A card is being dragged (a valid cell under it gets the accent outline). */
  dragging?: boolean;
  /** Why a drop here is refused (only while a card is dragged). */
  refused?: string;
  className?: string;
  children?: ReactNode;
}) {
  const { setNodeRef, isOver } = useDroppable({ id });
  const highlight = dragging && isOver && !refused;
  return (
    <div
      ref={setNodeRef}
      data-column={status}
      data-lane={laneKey}
      data-refused={refused ? '' : undefined}
      aria-label={refused ? `${statusLabel(status)}: cannot drop here, ${refused}` : undefined}
      className={cn(
        'flex min-h-16 min-w-0 flex-col gap-2.5 rounded-card bg-col-bg p-2.5 transition-shadow',
        highlight && 'outline-2 outline-offset-4 outline-accent',
        refused && 'opacity-50',
        className,
      )}
    >
      <p className="flex items-center gap-2 px-1 text-xs font-semibold text-muted md:hidden">
        <Dot tone={STATUS_STYLE[status].dot} square />
        {statusLabel(status)}
        <span className="font-mono text-[11px] font-normal tabular-nums">{count}</span>
      </p>
      {refused && <p className="px-1 text-xs text-muted">{refused}</p>}
      {count === 0 && !refused ? <p className="py-4 text-center text-xs text-muted">No tasks</p> : children}
    </div>
  );
}

/**
 * A draggable card in a swimlane cell: provides the card's `DragHandle` (pointer, touch and keyboard drag; id
 * `cardId(laneKey, taskId)`, so a card in several rows has one handle per row) and forwards Alt+Arrow key presses
 * to `onKeyMove`. `disabled` (archived tasks) renders no handle; `pending` dims a dropped card until its PATCH settles.
 * With a `workerRun` (the open run of an `awm worker` on this task) the worker's phase chip sits under the card.
 */
export function SwimlaneCard({
  id,
  taskId,
  disabled = false,
  pending = false,
  onKeyMove,
  workerRun,
  children,
}: {
  id: string;
  taskId: string;
  disabled?: boolean;
  pending?: boolean;
  onKeyMove?: (key: ArrowKey) => void;
  workerRun?: WorkerCurrentRun;
  children: ReactNode;
}) {
  const { attributes, listeners, setNodeRef, setActivatorNodeRef, isDragging } = useDraggable({ id, disabled });
  const onKeyDown = (e: KeyboardEvent) => {
    if (!onKeyMove || !e.altKey || e.ctrlKey || e.metaKey || e.shiftKey) return;
    if (e.key === 'ArrowLeft' || e.key === 'ArrowRight' || e.key === 'ArrowUp' || e.key === 'ArrowDown') {
      e.preventDefault(); // Alt+Left/Right would otherwise navigate the browser history
      onKeyMove(e.key);
    }
  };
  return (
    <div
      ref={setNodeRef}
      data-task-id={taskId}
      onKeyDown={onKeyDown}
      className={cn((isDragging || pending) && 'opacity-60')}
      aria-busy={pending || undefined}
    >
      <DragHandleProvider value={disabled ? null : { attributes, listeners, setActivatorNodeRef }}>
        {children}
      </DragHandleProvider>
      {workerRun && <CardWorkerChip run={workerRun} />}
    </div>
  );
}
