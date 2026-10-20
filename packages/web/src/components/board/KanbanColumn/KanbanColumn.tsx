import type { Status } from '@awm/shared';
import { useDroppable } from '@dnd-kit/core';
import { SortableContext, verticalListSortingStrategy } from '@dnd-kit/sortable';
import type { ReactNode } from 'react';
import { Badge } from '@/components/ui/Badge';
import { Button } from '@/components/ui/Button';
import { Dot } from '@/components/ui/Dot';
import { Icon } from '@/components/ui/Icon';
import { Tip } from '@/components/ui/Tooltip';
import { type WipStatus, wipTip } from '@/lib/tasks/priority';
import { STATUS_STYLE, statusLabel } from '@/lib/tasks/status';
import { cn } from '@/lib/utils';

/** dnd-kit droppable id of a board column (task ids are nanoids, so the prefix cannot clash). */
export const COLUMN_PREFIX = 'column:';
export const columnId = (status: Status) => `${COLUMN_PREFIX}${status}`;

/**
 * One board column (spec 3.1): header with the 10px colour square, the name and the count (the Done column adds
 * an accent "Archive N" link while `archivable` tasks exist), then the cards on a grey `bg-col-bg` container and the optional `footer` (more pages). `wip` (In progress, while the project's WIP limit is on) adds
 * a `n / limit` chip at the right of the header: n = the most in-progress tasks one agent holds, red when above the limit. The whole column is a drop target, so empty columns and the header area accept drops too;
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
  className,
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
  /** Extra classes of the column (the phone board hides the columns that are not picked). */
  className?: string;
  children: ReactNode;
}) {
  const { setNodeRef } = useDroppable({ id: columnId(status), disabled });
  return (
    <section
      ref={setNodeRef}
      aria-label={`${statusLabel(status)} (${count})`}
      data-column={status}
      className={cn(
        'group flex min-w-0 flex-col gap-2.5 rounded-card bg-col-bg p-2.5 transition-shadow',
        highlight && 'outline-2 outline-offset-4 outline-accent',
        className,
      )}
    >
      <ColumnHeader
        status={status}
        count={count}
        archivable={archivable}
        onArchive={onArchive}
        wip={wip}
        onHide={onHide}
      />
      <SortableContext items={ids} strategy={verticalListSortingStrategy} disabled={disabled}>
        <div className="flex min-h-24 flex-col gap-2.5">
          {ids.length === 0 ? <p className="py-6 text-center text-xs text-muted">No tasks</p> : children}
        </div>
      </SortableContext>
      {footer}
    </section>
  );
}

/**
 * A board column's header: the 10px colour square, the name and the mono count right after it (`·` before the count
 * below md); on the right (Done with `archivable` tasks) an "Archive N" link, else the optional WIP chip, and the
 * optional eye-off button. Shared by the flat board's
 * columns and the swimlane header strip.
 */
export function ColumnHeader({
  status,
  count,
  archivable = 0,
  onArchive,
  wip,
  onHide,
  className,
}: {
  status: Status;
  count: number;
  archivable?: number;
  onArchive?: () => void;
  wip?: WipStatus;
  onHide?: () => void;
  className?: string;
}) {
  const archiveLink = status === 'done' && archivable > 0 && onArchive;
  return (
    <header className={cn('group flex items-center justify-between gap-2 px-0.5 max-md:justify-start', className)}>
      <span className="flex items-center gap-2 text-sm font-semibold">
        <Dot tone={STATUS_STYLE[status].dot} square />
        {statusLabel(status)}
        <span aria-hidden className="-mx-1 font-normal text-muted md:hidden">
          ·
        </span>
        <span className="font-mono text-[11px] font-normal text-muted tabular-nums">{count}</span>
      </span>
      <span className="flex items-center gap-2">
        {archiveLink && (
          <Tip content="Hide every done task from the list and from agents (reversible)">
            <button
              type="button"
              className="text-xs text-accent-text no-underline hover:opacity-80"
              onClick={onArchive}
            >
              Archive {archivable}
            </button>
          </Tip>
        )}
        {!archiveLink && wip && (
          <Badge
            shape="square"
            tone={wip.max > wip.limit ? 'red' : wip.max === wip.limit ? 'amber' : 'neutral'}
            ring={wip.max < wip.limit}
            data-wip={wip.max > wip.limit ? 'over' : wip.max === wip.limit ? 'at' : 'under'}
            className="tabular-nums"
            tip={wipTip(wip)}
            aria-label={`WIP ${wip.max} of ${wip.limit} per agent`}
          >
            {wip.max} / {wip.limit}
          </Badge>
        )}
        {onHide && (
          <Tip content={`Hide the ${statusLabel(status)} column`}>
            <Button
              variant="icon"
              className="opacity-0 transition-opacity focus-visible:opacity-100 group-hover:opacity-100"
              onClick={onHide}
              aria-label={`Hide ${statusLabel(status)} column`}
            >
              <Icon name="eye-off" />
            </Button>
          </Tip>
        )}
      </span>
    </header>
  );
}
