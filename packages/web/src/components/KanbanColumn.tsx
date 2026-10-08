import type { CSSProperties, KeyboardEvent, ReactNode } from 'react';
import { useDroppable } from '@dnd-kit/core';
import { SortableContext, useSortable, verticalListSortingStrategy } from '@dnd-kit/sortable';
import { CSS } from '@dnd-kit/utilities';
import type { Status } from '@awm/shared';
import { COLUMN_TONES } from '../lib/board';
import { statusLabel } from '../lib/format';
import { DragHandleProvider } from './SortableList';
import { Dot } from './ui/Dot';

/** dnd-kit droppable id of a board column (task ids are nanoids, so the prefix cannot clash). */
export const COLUMN_PREFIX = 'column:';
export const columnId = (status: Status) => `${COLUMN_PREFIX}${status}`;

/**
 * One board column (spec 3.1): header with the 10px colour square, the name and the count (the Done column shows
 * an "Archive N" link instead while `archivable` tasks exist), then the cards on the page canvas (no column
 * background) and the optional `footer` (more pages). The whole column is a drop target, so empty columns and the header area accept drops too;
 * `highlight` outlines it while a dragged card is over it.
 */
export function KanbanColumn({
  status,
  ids,
  count,
  highlight,
  disabled,
  archivable = 0,
  onArchive,
  footer,
  children,
}: {
  status: Status;
  ids: string[];
  count: number;
  highlight: boolean;
  disabled: boolean;
  /** Done tasks "Archive done" would archive now (Done column only). */
  archivable?: number;
  /** Opens the "Archive done" confirmation. */
  onArchive?: () => void;
  /** Below the cards: the paged column's "load more" sentinel. */
  footer?: ReactNode;
  children: ReactNode;
}) {
  const { setNodeRef } = useDroppable({ id: columnId(status), disabled });
  const archiveLink = status === 'done' && archivable > 0 && onArchive;
  return (
    <section
      ref={setNodeRef}
      aria-label={`${statusLabel(status)} (${count})`}
      data-column={status}
      className={`flex min-w-0 flex-col gap-2 rounded-board transition-shadow ${highlight ? 'outline-2 outline-offset-4 outline-accent' : ''}`}
    >
      <header className="flex items-center justify-between gap-2 px-1 pb-1">
        <span className="flex items-center gap-2 text-sm font-semibold">
          <Dot tone={COLUMN_TONES[status]} square />
          {statusLabel(status)}
        </span>
        {archiveLink ? (
          <button
            type="button"
            className="text-[13px] text-muted underline-offset-2 hover:text-fg hover:underline"
            onClick={onArchive}
            title="Hide every done task from the list and from agents (reversible)"
          >
            Archive {archivable}
          </button>
        ) : (
          <span className="text-[13px] text-muted tabular-nums">{count}</span>
        )}
      </header>
      <SortableContext items={ids} strategy={verticalListSortingStrategy} disabled={disabled}>
        <div className="flex min-h-24 flex-col gap-2">
          {ids.length === 0 ? <p className="py-6 text-center text-xs text-muted">No tasks</p> : children}
        </div>
      </SortableContext>
      {footer}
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
