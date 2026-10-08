import type { CSSProperties, KeyboardEvent, ReactNode } from 'react';
import { useDroppable } from '@dnd-kit/core';
import { SortableContext, useSortable, verticalListSortingStrategy } from '@dnd-kit/sortable';
import { CSS } from '@dnd-kit/utilities';
import type { Status } from '@awm/shared';
import { statusLabel } from '../lib/format';
import { DragHandleProvider } from './SortableList';
import { StatusBadge } from './StatusBadge';

/** dnd-kit droppable id of a board column (task ids are nanoids, so the prefix cannot clash). */
export const COLUMN_PREFIX = 'column:';
export const columnId = (status: Status) => `${COLUMN_PREFIX}${status}`;

/**
 * One board column: header (status + count) and a scrollable card list. The whole column is a drop target, so
 * empty columns and the header area accept drops too; `highlight` rings it while a dragged card is over it.
 */
export function KanbanColumn({
  status,
  ids,
  count,
  highlight,
  disabled,
  children,
}: {
  status: Status;
  ids: string[];
  count: number;
  highlight: boolean;
  disabled: boolean;
  children: ReactNode;
}) {
  const { setNodeRef } = useDroppable({ id: columnId(status), disabled });
  return (
    <section
      ref={setNodeRef}
      aria-label={`${statusLabel(status)} (${count})`}
      data-column={status}
      className={`flex w-72 shrink-0 flex-col rounded-lg bg-slate-100 ring-inset transition-shadow md:w-auto md:min-w-[14rem] md:flex-1 dark:bg-zinc-900/60 ${highlight ? 'ring-2 ring-blue-400 dark:ring-blue-600' : ''}`}
    >
      <header className="flex items-center justify-between gap-2 px-3 pt-2.5 pb-1.5">
        <StatusBadge status={status} />
        <span className="text-xs font-medium text-slate-500 tabular-nums dark:text-zinc-400">{count}</span>
      </header>
      <SortableContext items={ids} strategy={verticalListSortingStrategy} disabled={disabled}>
        <div className="max-h-[70vh] min-h-24 flex-1 space-y-2 overflow-y-auto px-2 pb-2">
          {ids.length === 0 ? (
            <p className="py-6 text-center text-xs text-slate-400 dark:text-zinc-500">No tasks</p>
          ) : (
            children
          )}
        </div>
      </SortableContext>
    </section>
  );
}

/**
 * A sortable board card: provides the card's `DragHandle` (pointer, touch and dnd-kit keyboard drag) and forwards
 * Alt+Arrow key presses from anywhere inside the card to `onKeyMove`.
 */
export function KanbanItem({
  id,
  disabled,
  onKeyMove,
  children,
}: {
  id: string;
  disabled: boolean;
  onKeyMove: (key: 'ArrowLeft' | 'ArrowRight' | 'ArrowUp' | 'ArrowDown') => void;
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
    <div ref={setNodeRef} style={style} data-task-id={id} onKeyDown={onKeyDown} className={isDragging ? 'opacity-50' : ''}>
      <DragHandleProvider value={disabled ? null : { attributes, listeners, setActivatorNodeRef }}>
        {children}
      </DragHandleProvider>
    </div>
  );
}
