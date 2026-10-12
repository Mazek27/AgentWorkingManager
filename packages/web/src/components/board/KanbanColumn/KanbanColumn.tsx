import type { ReactNode } from 'react';
import { useDroppable } from '@dnd-kit/core';
import { SortableContext, verticalListSortingStrategy } from '@dnd-kit/sortable';
import type { Status } from '@awm/shared';
import { Badge } from '@/components/ui/Badge';
import { Button } from '@/components/ui/Button';
import { Dot } from '@/components/ui/Dot';
import { Icon } from '@/components/ui/Icon';
import { Tip } from '@/components/ui/Tooltip';
import type { WipStatus } from '@/lib/tasks/priority';
import { STATUS_STYLE, statusLabel } from '@/lib/tasks/status';
import { cn } from '@/lib/utils';

/** dnd-kit droppable id of a board column (task ids are nanoids, so the prefix cannot clash). */
export const COLUMN_PREFIX = 'column:';
export const columnId = (status: Status) => `${COLUMN_PREFIX}${status}`;

/** The `n / limit` chip's tooltip: the agents above the limit, or the limit and the busiest agent's count. */
function wipTip(wip: WipStatus): string {
  if (wip.over.length === 0) return `WIP limit per agent: ${wip.limit} (most held by one agent: ${wip.max})`;
  return [`Over the WIP limit (${wip.limit} per agent):`, ...wip.over.map((a) => `${a.name}: ${a.count} / ${wip.limit}`)].join('\n');
}

/**
 * One board column (spec 3.1): header with the 10px colour square, the name and the count (the Done column shows
 * an "Archive N" link instead while `archivable` tasks exist), then the cards on the page canvas (no column
 * background) and the optional `footer` (more pages). `wip` (In progress, while the project's WIP limit is on) adds
 * a `n / limit` chip before the count: n = the most in-progress tasks one agent holds, red when above the limit. The whole column is a drop target, so empty columns and the header area accept drops too;
 * `highlight` outlines it while a dragged card is over it. `onHide` adds an eye-off button at the right end of the header
 * that hides the column (the Board lists hidden columns above the grid to bring them back).
 */
export function KanbanColumn({
  status,
  ids,
  count,
  highlight,
  disabled,
  archivable = 0,
  onArchive,
  wip,
  onHide,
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
  /** Per-agent WIP against the project's limit (In progress column; absent = limit off). */
  wip?: WipStatus;
  /** Hides this column (shows the header's eye-off button). */
  onHide?: () => void;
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
        <span className="flex items-center gap-2">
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
          <span className="flex items-center gap-2">
            {wip && (
              <Badge
                tone={wip.max > wip.limit ? 'red' : 'neutral'}
                semantic
                className="tabular-nums"
                tip={wipTip(wip)}
                aria-label={`WIP ${wip.max} of ${wip.limit} per agent`}
              >
                {wip.max} / {wip.limit}
              </Badge>
            )}
            <span className="text-[13px] text-muted tabular-nums">{count}</span>
          </span>
        )}
        {onHide && (
          <Tip content={`Hide the ${statusLabel(status)} column`}>
            <Button variant="icon" onClick={onHide} aria-label={`Hide ${statusLabel(status)} column`}>
              <Icon name="eye-off" />
            </Button>
          </Tip>
        )}
        </span>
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

