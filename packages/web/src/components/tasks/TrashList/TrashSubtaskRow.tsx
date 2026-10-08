import { Link } from 'react-router';
import type { DeletedSubtask } from '@awm/shared';
import { useRestoreSubtask } from '@/api/queries';
import { btn, mutedText } from '@/lib/ui';
import { timeAgo } from '@/lib/format';
import { taskPath } from '@/lib/hrefs';

export function TrashSubtaskRow({ subtask, projectId, now }: { subtask: DeletedSubtask; projectId: string; now: number }) {
  const restore = useRestoreSubtask();
  return (
    <li className="px-4 py-3">
      <div className="flex flex-wrap items-center gap-2">
        <span className="min-w-0 flex-1 break-words text-sm">
          {subtask.title}{' '}
          <span className={`text-xs ${mutedText}`}>
            in{' '}
            <Link to={taskPath(projectId, subtask.taskId)} className="text-accent-text hover:underline">
              {subtask.taskTitle}
            </Link>
          </span>
        </span>
        <span className={`text-xs ${mutedText}`}>deleted {subtask.deletedAt ? timeAgo(subtask.deletedAt, now) : ''}</span>
        <button
          type="button"
          className={btn}
          disabled={restore.isPending}
          onClick={() => restore.mutate({ id: subtask.id, taskId: subtask.taskId, projectId })}
        >
          {restore.isPending ? 'Restoring...' : 'Restore'}
        </button>
      </div>
      {restore.error && <p className="mt-1 text-xs text-red-text">{restore.error.message}</p>}
    </li>
  );
}
