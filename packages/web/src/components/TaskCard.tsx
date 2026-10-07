import { Link } from 'react-router';
import type { TaskWithCounts } from '@awm/shared';
import { useTick } from '../hooks/useTick';
import { isLive, timeAgo } from '../lib/format';
import { card } from '../lib/ui';
import { LiveDot } from './LiveDot';
import { ProgressBar } from './ProgressBar';
import { StaleChip } from './StaleChip';
import { StatusBadge } from './StatusBadge';

export function TaskCard({ task }: { task: TaskWithCounts }) {
  const now = useTick();
  const { subtaskCounts: c, assignedAgent: agent } = task;
  const openSubtasks = c.total - c.done;
  return (
    <Link
      to={`/projects/${task.projectId}/tasks/${task.id}`}
      className={`${card} block p-3 transition-shadow hover:shadow-md`}
    >
      <div className="flex items-start justify-between gap-3">
        <h3 className="text-sm font-medium">{task.title}</h3>
        <div className="flex shrink-0 items-center gap-1.5">
          {task.status === 'done' && openSubtasks > 0 && (
            <span className="rounded-full bg-amber-100 px-2 py-0.5 text-xs font-medium text-amber-800 dark:bg-amber-950 dark:text-amber-200">
              open subtasks
            </span>
          )}
          <StatusBadge status={task.status} />
        </div>
      </div>
      {c.total > 0 && (
        <div className="mt-2">
          <ProgressBar done={c.done} total={c.total} />
        </div>
      )}
      <div className="mt-2 flex items-center justify-between gap-3 text-xs text-slate-500 dark:text-zinc-400">
        {agent ? (
          <span className="inline-flex items-center gap-1.5">
            <LiveDot live={isLive(agent, now)} />
            {agent.name}
            <StaleChip agent={agent} status={task.status} now={now} />
          </span>
        ) : (
          <span>Unassigned</span>
        )}
        <span>{timeAgo(task.updatedAt, now)}</span>
      </div>
    </Link>
  );
}
