import type { TaskDetail } from '@/api/queries/taskDetail';
import { useRestoreTask } from '@/api/queries';
import { MutationError } from '@/components/common/MutationError';
import { Button } from '@/components/ui/Button';
import { RelativeTime } from '@/components/common/RelativeTime';
import { DELETED_BANNER_NOTE } from '@/lib/tasks/trash';

/** Banner of a task in the trash: when it was deleted, and Restore. */
export function DeletedTaskBanner({ task, now }: { task: TaskDetail; now: number }) {
  const restore = useRestoreTask();
  if (!task.deletedAt) return null;
  return (
    <div
      role="status"
      className="flex flex-wrap items-center justify-between gap-2 rounded-board border border-amber-bar/50 bg-amber-chip px-4 py-3 text-sm text-amber-text"
    >
      <span>
        In the trash since <RelativeTime iso={task.deletedAt} now={now} />. {DELETED_BANNER_NOTE}
      </span>
      <Button disabled={restore.isPending} onClick={() => restore.mutate({ id: task.id, projectId: task.projectId })}>
        {restore.isPending ? 'Restoring...' : 'Restore'}
      </Button>
      <MutationError error={restore.error} className="w-full" />
    </div>
  );
}
