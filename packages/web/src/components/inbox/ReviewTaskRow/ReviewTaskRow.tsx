import { Link } from 'react-router';
import type { OverviewTask } from '@awm/shared';
import { useScrollIntoViewWhen } from '@/hooks/useScrollIntoViewWhen';
import { RelativeTime } from '@/components/common/RelativeTime';
import { selectedRowClass } from '@/components/ui/Card';
import { cn } from '@/lib/utils';

/**
 * One row of the Inbox "To review" tab (a `Link` to its `?tab=review&task=` deep link, CONTRACT "Review gate"):
 * `project · agent` + compact age since the task went into review (its `updatedAt`), then the task title (600) and
 * its subtask progress. The selected row is white with the inset accent bar and `aria-current`.
 */
export function ReviewTaskRow({ task, href, selected, now }: { task: OverviewTask; href: string; selected: boolean; now: number }) {
  const ref = useScrollIntoViewWhen<HTMLAnchorElement>(selected);
  const c = task.subtaskCounts;
  return (
    <Link
      ref={ref}
      to={href}
      replace
      aria-current={selected ? 'true' : undefined}
      className={cn('flex flex-col gap-1 border-t border-line px-5 py-3.5 last:border-b hover:bg-surface', selected && ['bg-surface', selectedRowClass])}
    >
      <span className="flex justify-between gap-2 text-xs text-muted">
        <span className="truncate">
          {task.projectName} · {task.assignedAgent?.name ?? 'unassigned'}
        </span>
        <RelativeTime iso={task.updatedAt} now={now} format="compact" className="shrink-0" />
      </span>
      <span className="break-words font-semibold">{task.title}</span>
      {c.total > 0 && (
        <span className="text-[13px] text-fg-body">
          {c.done}/{c.total} subtasks done
        </span>
      )}
    </Link>
  );
}
