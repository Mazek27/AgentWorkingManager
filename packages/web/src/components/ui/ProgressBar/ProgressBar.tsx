import type { Status } from '@awm/shared';
import { StatusStackBar } from '@/components/ui/StatusStackBar';
import { taskCountsRow } from '@/lib/projects/projects';
import { cn } from '@/lib/utils';

/** A status histogram with its total: `subtaskCounts` of a task, `taskCounts` of a milestone. */
export type ProgressCounts = Partial<Record<Status, number>> & { done: number; total: number };

/**
 * Progress: an 8px (`bare` / `compact` / `thin`: 4px) `StatusStackBar` (projects palette: todo, in progress, blocked, in review, done segments) with the
 * per-status breakdown as its tooltip, `done / total` label to the right. Width comes from the parent (`className`,
 * e.g. `w-[140px]`); the bar itself fills it.
 */
export function ProgressBar({
  counts,
  className = '',
  bare = false,
  compact = false,
  thin = false,
}: {
  counts: ProgressCounts;
  className?: string;
  /** Just a thin 4px bar, no `done / total` label (the List row); the tooltip and aria stay. */
  bare?: boolean;
  /** Board card: a 4px bar and a `done/total` label without spaces. */
  compact?: boolean;
  /** A 4px bar with the full `done / total` label (the task page Subtasks header). */
  thin?: boolean;
}) {
  const { total, ...values } = counts;
  const { done } = counts;
  return (
    <div
      className={cn('flex items-center gap-2', className)}
      role="progressbar"
      aria-valuemin={0}
      aria-valuemax={total}
      aria-valuenow={done}
    >
      <StatusStackBar
        values={values}
        palette="projects"
        size={bare || compact || thin ? 'xs' : 'sm'}
        label={taskCountsRow(values).join(', ')}
        className={bare ? 'h-1' : compact || thin ? 'h-1 min-w-16' : 'min-w-16'}
      />
      {!bare && (
        <span className="whitespace-nowrap font-mono text-[11px] tabular-nums text-muted">
          {compact ? `${done}/${total}` : `${done} / ${total}`}
        </span>
      )}
    </div>
  );
}
