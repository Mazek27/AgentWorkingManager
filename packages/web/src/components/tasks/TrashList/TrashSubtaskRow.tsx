import type { DeletedSubtask } from '@awm/shared';
import { Link } from 'react-router';
import { useRestoreSubtask } from '@/api/queries';
import { MutationError } from '@/components/common/MutationError';
import { RelativeTime } from '@/components/common/RelativeTime';
import { Button } from '@/components/ui/Button';
import { taskPath } from '@/lib/nav/hrefs';

/** A deleted subtask of a live task in the trash: title `in <task link>`, deleted time, Restore. */
export function TrashSubtaskRow({
  subtask,
  projectId,
  now,
}: {
  subtask: DeletedSubtask;
  projectId: string;
  now: number;
}) {
  const restore = useRestoreSubtask();
  return (
    <li className="px-4 py-3">
      <div className="flex flex-wrap items-center gap-2">
        <span className="min-w-0 flex-1 break-words text-sm">
          {subtask.title}{' '}
          <span className="text-xs text-muted">
            in{' '}
            <Link to={taskPath(projectId, subtask.taskId)} className="text-accent-text hover:underline">
              {subtask.taskTitle}
            </Link>
          </span>
        </span>
        <span className="text-xs text-muted">
          deleted {subtask.deletedAt && <RelativeTime iso={subtask.deletedAt} now={now} />}
        </span>
        <Button
          disabled={restore.isPending}
          onClick={() => restore.mutate({ id: subtask.id, taskId: subtask.taskId, projectId })}
        >
          {restore.isPending ? 'Restoring...' : 'Restore'}
        </Button>
      </div>
      <MutationError error={restore.error} size="xs" className="mt-1" />
    </li>
  );
}
