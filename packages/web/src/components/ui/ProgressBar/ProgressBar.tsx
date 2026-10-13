import type { Status } from '@awm/shared';
import { StatusStackBar } from '@/components/ui/StatusStackBar';
import { taskCountsRow } from '@/lib/projects/projects';
import { cn } from '@/lib/utils';

/** A status histogram with its total: `subtaskCounts` of a task, `taskCounts` of a milestone. */
export type ProgressCounts = Partial<Record<Status, number>> & { done: number; total: number };

/**
 * Progress: an 8px `StatusStackBar` (projects palette: todo, in progress, blocked, in review, done segments) with the
 * per-status breakdown as its tooltip, `done / total` label to the right. Width comes from the parent (`className`,
 * e.g. `w-[140px]`); the bar itself fills it. `compact` (board card): a thinner bar and `done/total` without spaces.
 */
export function ProgressBar({ counts, className = '', compact = false }: { counts: ProgressCounts; className?: string; compact?: boolean }) {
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
      <StatusStackBar values={values} palette="projects" size={compact ? 'xs' : 'sm'} label={taskCountsRow(values).join(', ')} className="min-w-16" />
      <span className="whitespace-nowrap font-mono text-[11px] tabular-nums text-muted">
        {compact ? `${done}/${total}` : `${done} / ${total}`}
      </span>
    </div>
  );
}
