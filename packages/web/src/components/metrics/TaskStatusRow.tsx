import { Link } from 'react-router';
import type { StatusMs, SubtaskMetrics, TaskMetrics } from '@awm/shared';
import { proportionPct, totalMs } from '../../lib/metrics';
import { Chip } from '../ui/Chip';
import { StatusStackBar } from '../ui/StatusStackBar';
import { STATUS_ORDER, statusLabel } from '@/lib/status';
import { formatDuration } from '@/lib/format';
import { taskPath } from '@/lib/hrefs';

/** Tooltip of a stacked bar: `To do: 1h 05m · In progress: 3h 20m`. */
export function barTitle(ms: StatusMs): string {
  return STATUS_ORDER.filter((s) => ms[s] > 0)
    .map((s) => `${statusLabel(s)}: ${formatDuration(ms[s])}`)
    .join(' · ');
}

/** Row grid: disclosure · title (240px, ellipsis) · bar (scaled to the longest task) · duration (64px, right). */
const ROW = 'grid grid-cols-[16px_minmax(0,240px)_minmax(0,1fr)_64px] items-center gap-3.5';

function SubtaskRow({ subtask, maxMs }: { subtask: SubtaskMetrics; maxMs: number }) {
  const total = totalMs(subtask.statusMs);
  return (
    <li className={ROW}>
      <span />
      <span className={`truncate pl-4 text-[13px] ${subtask.deleted ? 'text-muted line-through' : 'text-fg-body'}`} title={subtask.title}>
        {subtask.title}
      </span>
      <StatusStackBar
        values={subtask.statusMs}
        palette="metrics"
        size="sm"
        title={barTitle(subtask.statusMs)}
        style={{ width: `max(6px, ${proportionPct(total, maxMs)}%)` }}
      />
      <span className="text-right text-xs tabular-nums text-muted">{formatDuration(total)}</span>
    </li>
  );
}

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
            <SubtaskRow key={s.id} subtask={s} maxMs={maxMs} />
          ))}
        </ul>
      )}
    </li>
  );
}
