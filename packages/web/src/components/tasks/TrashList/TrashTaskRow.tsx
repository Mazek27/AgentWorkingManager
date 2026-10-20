import type { TaskWithCounts } from '@awm/shared';
import { Link } from 'react-router';
import { useRestoreTask } from '@/api/queries';
import { MutationError } from '@/components/common/MutationError';
import { RelativeTime } from '@/components/common/RelativeTime';
import { StatusBadge } from '@/components/common/StatusBadge';
import { Button } from '@/components/ui/Button';
import { countLabel } from '@/lib/format';
import { taskPath } from '@/lib/nav/hrefs';

/** A deleted task in the trash: title link (read-only task page), status, subtask progress, deleted time, Restore. */
export function TrashTaskRow({ task, now }: { task: TaskWithCounts; now: number }) {
  const restore = useRestoreTask();
  const subs = task.subtaskCounts.total;
  return (
    <li className="px-4 py-3">
      <div className="flex flex-wrap items-center gap-2">
        <Link
          to={taskPath(task.projectId, task.id)}
          className="min-w-0 flex-1 break-words text-sm font-semibold hover:text-accent"
        >
          {task.title}
        </Link>
        <StatusBadge status={task.status} />
        {subs > 0 && (
          <span className="text-xs text-muted">
            {task.subtaskCounts.done}/{countLabel(subs, 'subtask')} done
          </span>
        )}
        <span className="text-xs text-muted">
          deleted {task.deletedAt && <RelativeTime iso={task.deletedAt} now={now} />}
        </span>
        <Button disabled={restore.isPending} onClick={() => restore.mutate({ id: task.id, projectId: task.projectId })}>
          {restore.isPending ? 'Restoring...' : 'Restore'}
        </Button>
      </div>
      <MutationError error={restore.error} size="xs" className="mt-1" />
    </li>
  );
}
