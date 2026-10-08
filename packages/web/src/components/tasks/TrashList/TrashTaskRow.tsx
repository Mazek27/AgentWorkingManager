import { Link } from 'react-router';
import type { TaskWithCounts } from '@awm/shared';
import { useRestoreTask } from '@/api/queries';
import { btn, mutedText } from '@/lib/ui';
import { StatusBadge } from '@/components/common/StatusBadge';
import { timeAgo } from '@/lib/format';
import { taskPath } from '@/lib/hrefs';

export function TrashTaskRow({ task, now }: { task: TaskWithCounts; now: number }) {
  const restore = useRestoreTask();
  const subs = task.subtaskCounts.total;
  return (
    <li className="px-4 py-3">
      <div className="flex flex-wrap items-center gap-2">
        <Link to={taskPath(task.projectId, task.id)} className="min-w-0 flex-1 break-words text-sm font-semibold hover:text-accent">
          {task.title}
        </Link>
        <StatusBadge status={task.status} />
        {subs > 0 && (
          <span className={`text-xs ${mutedText}`}>
            {task.subtaskCounts.done}/{subs} subtask{subs === 1 ? '' : 's'} done
          </span>
        )}
        <span className={`text-xs ${mutedText}`}>deleted {task.deletedAt ? timeAgo(task.deletedAt, now) : ''}</span>
        <button
          type="button"
          className={btn}
          disabled={restore.isPending}
          onClick={() => restore.mutate({ id: task.id, projectId: task.projectId })}
        >
          {restore.isPending ? 'Restoring...' : 'Restore'}
        </button>
      </div>
      {restore.error && <p className="mt-1 text-xs text-red-text">{restore.error.message}</p>}
    </li>
  );
}
