import type { ChildCounts } from '@awm/shared';
import { StatusStackBar } from '@/components/ui/StatusStackBar';
import { cn } from '@/lib/utils';

/** `2 of 5 child tasks done` (`1 child task` in the singular). */
export const epicProgressText = ({ total, done }: ChildCounts): string =>
  `${done} of ${total} child ${total === 1 ? 'task' : 'tasks'} done`;

/**
 * Progress of an epic (CONTRACT "Parent tasks (epics)"): its live direct child tasks, archived ones counted as done.
 * A `Child tasks` caption (so it is not mistaken for the step bar), an 8px bar (open / done segments) and `done / total`;
 * `compact` drops the caption. Renders nothing for a task without children.
 */
export function EpicProgress({
  counts,
  compact = false,
  className,
}: {
  counts: ChildCounts;
  compact?: boolean;
  className?: string;
}) {
  const { total, done } = counts;
  if (total <= 0) return null;
  const text = epicProgressText(counts);
  return (
    <div
      className={cn('flex items-center gap-2', className)}
      role="progressbar"
      aria-label={text}
      aria-valuemin={0}
      aria-valuemax={total}
      aria-valuenow={done}
    >
      {!compact && <span className="whitespace-nowrap text-xs text-muted">Child tasks</span>}
      <StatusStackBar
        values={{ todo: Math.max(0, total - done), done }}
        palette="projects"
        size="sm"
        label={text}
        className="min-w-16"
      />
      <span className="whitespace-nowrap text-xs tabular-nums text-muted">
        {done} / {total}
      </span>
    </div>
  );
}
