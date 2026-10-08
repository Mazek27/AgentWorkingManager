import { Link } from 'react-router';
import type { TaskMetrics } from '@awm/shared';
import { proportionPct, totalMs } from '@/lib/metrics';
import { Chip } from '@/components/ui/Chip';
import { StatusStackBar } from '@/components/ui/StatusStackBar';
import { formatDuration } from '@/lib/format';
import { taskPath } from '@/lib/hrefs';
import { ROW } from './rowGrid';
import { SubtaskStatusRow } from './SubtaskStatusRow';
import { barTitle } from './barTitle';

/**
 * One task of the Time-in-status card: title link, 10px stacked bar whose width is the task's total relative to
 * the longest listed task (`maxMs`), duration; a disclosure opens the subtask rows (`detail` comes from the
 * `includeSubtasks` query, undefined while it loads).
 */
export function TaskStatusRow({
  projectId,
  task,
  maxMs,
  expanded,
  onToggle,
  detail,
}: {
  projectId: string;
  task: TaskMetrics;
  maxMs: number;
  expanded: boolean;
  onToggle: () => void;
  detail: TaskMetrics | undefined;
}) {
  const total = totalMs(task.statusMs);
  return (
    <li>
      <div className={ROW}>
        <button
          type="button"
          onClick={onToggle}
          aria-expanded={expanded}
          aria-label={expanded ? 'Hide subtasks' : 'Show subtasks'}
          className="text-xs text-muted hover:text-fg"
        >
          {expanded ? '▾' : '▸'}
        </button>
        <span className="flex min-w-0 items-center gap-2">
          {task.deleted ? (
            <span className="truncate text-muted line-through" title={task.title}>
              {task.title}
            </span>
          ) : (
            <Link to={taskPath(projectId, task.id)} className="truncate hover:text-accent" title={task.title}>
              {task.title}
            </Link>
          )}
          {task.deleted && <Chip>deleted</Chip>}
          {task.archived && <Chip>archived</Chip>}
        </span>
        <StatusStackBar
          values={task.statusMs}
          palette="metrics"
          size="md"
          title={barTitle(task.statusMs)}
          style={{ width: `max(6px, ${proportionPct(total, maxMs)}%)` }}
        />
        <span className="text-right text-[13px] tabular-nums text-muted">{formatDuration(total)}</span>
      </div>
      {expanded && (
        <ul className="mt-2 flex flex-col gap-2">
          {!detail && <li className="pl-[30px] text-xs text-muted">Loading subtasks...</li>}
          {detail?.subtasks?.length === 0 && <li className="pl-[30px] text-xs text-muted">No subtask time in this window.</li>}
          {detail?.subtasks?.map((s) => (
            <SubtaskStatusRow key={s.id} subtask={s} maxMs={maxMs} />
          ))}
        </ul>
      )}
    </li>
  );
}
