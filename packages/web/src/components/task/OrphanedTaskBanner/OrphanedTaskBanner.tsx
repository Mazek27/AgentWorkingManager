import type { TaskDetail } from '@/api/queries/taskDetail';
import { RelativeTime } from '@/components/common/RelativeTime';
import { AutoResumeBadge } from '@/components/task/AutoResumeBadge';
import { Button } from '@/components/ui/Button';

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
  const agent = task.assignedAgent;
  if (!(task.orphaned && agent)) return null;
  return (
    <div
      role="status"
      className="flex flex-wrap items-center justify-between gap-2 rounded-board border border-red-border bg-red-bg px-4 py-3 text-sm text-red-text"
    >
      <span>
        Orphaned: {agent.name} stopped responding <RelativeTime iso={agent.staleAt ?? agent.lastSeenAt} now={now} />.
        Another agent can take it over. <AutoResumeBadge taskId={task.id} attempts={task.autoResumeAttempts} />
      </span>
      <Button disabled={pending} onClick={onUnassign}>
        Unassign
      </Button>
    </div>
  );
}
