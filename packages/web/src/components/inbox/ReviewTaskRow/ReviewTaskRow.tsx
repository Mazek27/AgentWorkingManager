import type { OverviewSummaryTask } from '@awm/shared';
import { Link } from 'react-router';
import { LiveDot } from '@/components/common/LiveDot';
import { RelativeTime } from '@/components/common/RelativeTime';
import { selectedRowClass } from '@/components/ui/Card';
import { useScrollIntoViewWhen } from '@/hooks/useScrollIntoViewWhen';
import type { AgentState } from '@/lib/agents/agents';
import { cn } from '@/lib/utils';

/**
 * One row of the Inbox "To review" tab (a `Link` to its `?tab=review&task=` deep link, CONTRACT "Review gate"), same
 * grammar as the question row. Line 1: agent state dot (when known), bold agent name, "in review <age>" (the task's
 * `updatedAt`). Line 2: the task title (600). Line 3: mono task key, subtask progress `done/total` and the project name.
 * The selected row is white with the inset accent bar and `aria-current`.
 */
export function ReviewTaskRow({
  task,
  href,
  selected,
  now,
  agentState = null,
}: {
  task: Pick<OverviewSummaryTask, 'updatedAt' | 'title' | 'key' | 'subtaskCounts' | 'projectName'> & {
    assignedAgent: { id: string; name: string } | null;
  };
  href: string;
  selected: boolean;
  now: number;
  agentState?: AgentState | null;
}) {
  const ref = useScrollIntoViewWhen<HTMLAnchorElement>(selected);
  const c = task.subtaskCounts;
  return (
    <Link
      ref={ref}
      to={href}
      replace
      aria-current={selected ? 'true' : undefined}
      className={cn(
        'flex flex-col gap-1 border-t border-line px-5 py-3.5 last:border-b hover:bg-surface',
        selected && ['bg-surface', selectedRowClass],
      )}
    >
      <span className="flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-muted">
        {agentState && <LiveDot state={agentState} />}
        <span className="min-w-0 truncate font-bold text-fg">{task.assignedAgent?.name ?? 'unassigned'}</span>
        <span className="shrink-0">
          in review <RelativeTime iso={task.updatedAt} now={now} format="compact" />
        </span>
      </span>
      <span className="break-words text-[13.5px] font-semibold">{task.title}</span>
      <span className="flex flex-wrap items-center gap-x-2 gap-y-1 text-[13px] text-fg-body">
        {task.key && <span className="shrink-0 font-mono text-xs text-muted">{task.key}</span>}
        {c.total > 0 && (
          <span>
            {c.done}/{c.total} subtasks done
          </span>
        )}
        <span className="text-xs text-muted">{task.projectName}</span>
      </span>
    </Link>
  );
}
