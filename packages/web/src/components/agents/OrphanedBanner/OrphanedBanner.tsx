import type { OverviewSummaryTask, TaskAgentRef } from '@awm/shared';
import { useState } from 'react';
import { Link } from 'react-router';
import { DashedCircleIcon } from '@/components/common/BadgeIcons';
import { MutationError } from '@/components/common/MutationError';
import { RelativeTime } from '@/components/common/RelativeTime';
import { Badge } from '@/components/ui/Badge';
import { Button } from '@/components/ui/Button';
import { Tip } from '@/components/ui/Tooltip';
import { taskPath } from '@/lib/nav/hrefs';

export type OrphanedTask = OverviewSummaryTask & { assignedAgent: TaskAgentRef };

/**
 * Compact red one-line banner above the agents table: an `orphaned` chip, "N task(s) lost their agent" and a
 * "Show tasks" toggle. Collapsed by default; expanded it lists one row per orphaned task (`<agent> stopped
 * responding <ago> while holding "<task>" in <project>`) with an Unassign button (`PATCH {assignedAgentId: null}`).
 * `defaultOpen` starts it expanded (tests).
 */
export function OrphanedBanner({
  tasks,
  now,
  pending,
  error,
  onUnassign,
  defaultOpen = false,
}: {
  tasks: readonly OrphanedTask[];
  now: number;
  pending: boolean;
  error: Error | null;
  onUnassign: (task: OrphanedTask) => void;
  defaultOpen?: boolean;
}) {
  const [open, setOpen] = useState(defaultOpen);
  const n = tasks.length;
  return (
    <div
      role="status"
      className="flex flex-col gap-2 rounded-lg border border-red-border bg-red-bg px-3 py-2 text-[13px] text-red-text"
    >
      <div className="flex items-center gap-2.5">
        <Badge tone="red" semantic icon={<DashedCircleIcon />}>
          orphaned
        </Badge>
        <span className="min-w-0 flex-1 text-fg">
          {n === 1 ? '1 task lost its agent · claim it or reassign' : `${n} tasks lost their agent · claim or reassign`}
        </span>
        <Button variant="link" aria-expanded={open} onClick={() => setOpen((o) => !o)}>
          {open ? 'Hide tasks' : 'Show tasks'}
        </Button>
      </div>
      {open &&
        tasks.map((t) => (
          <div key={t.id} className="flex flex-wrap items-center justify-between gap-3">
            <span>
              {t.assignedAgent.name} stopped responding{' '}
              <RelativeTime iso={t.assignedAgent.staleAt ?? t.assignedAgent.lastSeenAt} now={now} /> while holding{' '}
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
