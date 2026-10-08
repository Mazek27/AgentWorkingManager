import type { ReactNode } from 'react';
import { useDroppable } from '@dnd-kit/core';
import { SortableContext, verticalListSortingStrategy } from '@dnd-kit/sortable';
import type { Status } from '@awm/shared';
import { Dot } from '@/components/ui/Dot';
import { Tip } from '@/components/ui/Tooltip';
import { STATUS_STYLE, statusLabel } from '@/lib/status';
import { cn } from '@/lib/utils';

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
      className={cn('flex min-w-0 flex-col gap-2 rounded-board transition-shadow', highlight && 'outline-2 outline-offset-4 outline-accent')}
    >
      <header className="flex items-center justify-between gap-2 px-1 pb-1">
        <span className="flex items-center gap-2 text-sm font-semibold">
          <Dot tone={STATUS_STYLE[status].dot} square />
          {statusLabel(status)}
        </span>
        {archiveLink ? (
          <Tip content="Hide every done task from the list and from agents (reversible)">
            <button
              type="button"
              className="text-[13px] text-muted underline-offset-2 hover:text-fg hover:underline"
              onClick={onArchive}
            >
              Archive {archivable}
            </button>
          </Tip>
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

