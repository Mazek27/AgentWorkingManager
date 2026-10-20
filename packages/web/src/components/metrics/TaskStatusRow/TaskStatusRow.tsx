import type { TaskMetrics } from '@awm/shared';
import { Link } from 'react-router';
import { MetricsRow } from '@/components/metrics/MetricsRow';
import { Badge } from '@/components/ui/Badge';
import { StatusStackBar } from '@/components/ui/StatusStackBar';
import { Tip } from '@/components/ui/Tooltip';
import { formatDuration } from '@/lib/format';
import { taskPath } from '@/lib/nav/hrefs';
import { barTitle, totalMs } from '@/lib/projects/metrics';

/**
 * One task of the Time-in-status card: `key · title (link) · 150px stacked bar · total`. A deleted task is dimmed
 * with a `deleted` Meta chip and no link; `archived` gets the same chip. `taskKey` is looked up by the card (absent = title only).
 */
export function TaskStatusRow({
  projectId,
  task,
  taskKey,
}: {
  projectId: string;
  task: TaskMetrics;
  taskKey?: string | null;
}) {
  const total = totalMs(task.statusMs);
  const title = (
    <Tip content={task.title}>
      {task.deleted ? (
        <span className="line-through">{task.title}</span>
      ) : (
        <Link to={taskPath(projectId, task.id)} className="hover:text-accent">
          {task.title}
        </Link>
      )}
    </Tip>
  );
  return (
    <MetricsRow rowKey={taskKey} title={title} dimmed={task.deleted}>
      {task.deleted && <Badge className="text-muted">deleted</Badge>}
      {task.archived && <Badge className="text-muted">archived</Badge>}
      <StatusStackBar
        values={task.statusMs}
        palette="metrics"
        size="md"
        label={barTitle(task.statusMs)}
        className="w-[150px] shrink-0"
      />
      <span className="min-w-10 shrink-0 whitespace-nowrap text-right font-mono text-[11px] tabular-nums text-muted">
        {formatDuration(total)}
      </span>
    </MetricsRow>
  );
}
