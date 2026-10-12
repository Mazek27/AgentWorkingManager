import { Link } from 'react-router';
import type { Agent, OverviewTask } from '@awm/shared';
import { countLabel } from '@/lib/format/text';
import { MutationError } from '@/components/common/MutationError';
import { RelativeTime } from '@/components/common/RelativeTime';
import { Button } from '@/components/ui/Button';
import { Tip } from '@/components/ui/Tooltip';
import { taskPath } from '@/lib/nav/hrefs';

export type OrphanedTask = OverviewTask & { assignedAgent: Agent };

/**
 * Red banner above the agents table: one line per orphaned task (`<agent> stopped responding <ago> while
 * holding "<task>" in <project>`) with an Unassign button (`PATCH {assignedAgentId: null}`).
 */
export function OrphanedBanner({
  tasks,
  now,
  pending,
  error,
  onUnassign,
}: {
  tasks: readonly OrphanedTask[];
  now: number;
  pending: boolean;
  error: Error | null;
  onUnassign: (task: OrphanedTask) => void;
}) {
  const n = tasks.length;
  return (
    <div role="status" className="flex flex-col gap-2 rounded-board border border-red-border bg-red-bg px-4 py-3 text-red-text">
      {tasks.map((t, i) => (
        <div key={t.id} className="flex flex-wrap items-center justify-between gap-3">
          <span>
            {i === 0 && (
              <strong className="font-semibold">
                {countLabel(n, 'orphaned task')}.
              </strong>
            )}{' '}
            {t.assignedAgent.name} stopped responding <RelativeTime iso={t.assignedAgent.staleAt ?? t.assignedAgent.lastSeenAt} now={now} /> while
            holding{' '}
            <Link to={taskPath(t.projectId, t.id)} className="font-medium underline-offset-2 hover:underline">
              “{t.title}”
            </Link>{' '}
            in {t.projectName}.
          </span>
          <Tip content="Remove the assignee (status is kept); any agent can then claim the task" wrap={pending}>
            <Button variant="danger" disabled={pending} onClick={() => onUnassign(t)}>
              Unassign
            </Button>
          </Tip>
        </div>
      ))}
      <MutationError error={error} />
    </div>
  );
}
