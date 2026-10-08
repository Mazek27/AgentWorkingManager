import type { TaskDetail } from '@awm/shared';
import { timeAgo } from '@/lib/format';
import { btn } from '@/lib/ui';

/** Red banner of a task whose assigned agent stopped responding: Unassign frees it for another agent. */
export function OrphanedTaskBanner({
  task,
  now,
  pending,
  onUnassign,
}: {
  task: TaskDetail;
  now: number;
  pending: boolean;
  onUnassign: () => void;
}) {
  if (!(task.orphaned && task.assignedAgent)) return null;
  return (
    <div
      role="status"
      className="flex flex-wrap items-center justify-between gap-2 rounded-board border border-red-border bg-red-bg px-4 py-3 text-sm text-red-text"
    >
      <span>
        Orphaned: {task.assignedAgent.name} stopped responding{' '}
        {timeAgo(task.assignedAgent.staleAt ?? task.assignedAgent.lastSeenAt, now)}. Another agent can take it over.
      </span>
      <button type="button" className={btn} disabled={pending} onClick={onUnassign}>
        Unassign
      </button>
    </div>
  );
}
