import type { CSSProperties, KeyboardEvent, ReactNode } from 'react';
import { useSortable } from '@dnd-kit/sortable';
import { CSS } from '@dnd-kit/utilities';
import type { WorkerCurrentRun } from '@awm/shared';
import { DragHandleProvider } from '@/components/common/DragHandle';
import { WorkerPhaseChip } from '@/components/workers/WorkerPhaseChip';
import { useTick } from '@/hooks/useTick';
import type { ArrowKey } from '@/lib/tasks/board';

/**
 * A sortable board card: provides the card's `DragHandle` (pointer, touch and dnd-kit keyboard drag) and forwards
 * Alt+Arrow key presses from anywhere inside the card to `onKeyMove`. With a `workerRun` (the open run of an
 * `awm worker` on this task) the worker's phase chip sits under the card.
 */
export function KanbanItem({
  id,
  disabled,
  onKeyMove,
  workerRun,
  children,
}: {
  id: string;
  disabled: boolean;
  onKeyMove: (key: ArrowKey) => void;
  workerRun?: WorkerCurrentRun;
  children: ReactNode;
}) {
  const { attributes, listeners, setNodeRef, setActivatorNodeRef, transform, transition, isDragging } = useSortable({
    id,
    disabled,
  });
  const style: CSSProperties = { transform: CSS.Translate.toString(transform), transition };
  const onKeyDown = (e: KeyboardEvent) => {
    if (disabled || !e.altKey || e.ctrlKey || e.metaKey || e.shiftKey) return;
    if (e.key === 'ArrowLeft' || e.key === 'ArrowRight' || e.key === 'ArrowUp' || e.key === 'ArrowDown') {
      e.preventDefault(); // Alt+Left/Right would otherwise navigate the browser history
      onKeyMove(e.key);
    }
  };
  return (
    <div ref={setNodeRef} style={style} data-task-id={id} onKeyDown={onKeyDown} className={isDragging ? 'opacity-50' : undefined}>
      <DragHandleProvider value={disabled ? null : { attributes, listeners, setActivatorNodeRef }}>
        {children}
      </DragHandleProvider>
      {workerRun && <CardWorkerChip run={workerRun} />}
    </div>
  );
}

/** The phase chip under a board card; ticks so the elapsed time and the silence warning stay current. */
function CardWorkerChip({ run }: { run: WorkerCurrentRun }) {
  const now = useTick();
  return (
    <div className="mt-1 flex px-1" data-worker-run={run.id}>
      <WorkerPhaseChip run={run} now={now} />
    </div>
  );
}
