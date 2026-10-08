import type { TaskDetail } from '@awm/shared';
import { useRestoreTask } from '@/api/queries';
import { deletedBannerText } from '@/lib/trash';
import { btn } from '@/lib/ui';

/** Banner of a task in the trash: when it was deleted, and Restore. */
export function DeletedTaskBanner({ task, now }: { task: TaskDetail; now: number }) {
  const restore = useRestoreTask();
  if (!task.deletedAt) return null;
  return (
    <div
      role="status"
      className="flex flex-wrap items-center justify-between gap-2 rounded-board border border-amber-bar/50 bg-amber-chip px-4 py-3 text-sm text-amber-text"
    >
      <span>{deletedBannerText(task.deletedAt, now)}</span>
      <button
        type="button"
        className={btn}
        disabled={restore.isPending}
        onClick={() => restore.mutate({ id: task.id, projectId: task.projectId })}
      >
        {restore.isPending ? 'Restoring...' : 'Restore'}
      </button>
      {restore.error && <p className="w-full text-sm text-red-text">{restore.error.message}</p>}
    </div>
  );
}
