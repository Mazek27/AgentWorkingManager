import type { TaskWithCounts } from '@awm/shared';
import { DashedCircleIcon } from '@/components/common/BadgeIcons';
import { Badge } from '@/components/ui/Badge';

/**
 * Red "orphaned" chip (Alert family, dashed-circle icon) for an open task whose agent the server marked stale (`task.orphaned`):
 * any other agent may claim it (CONTRACT "Agent staleness").
 */
export function OrphanedPill({
  task,
}: {
  task: Pick<TaskWithCounts, 'orphaned'> & { assignedAgent: { name: string } | null | undefined };
}) {
  if (!task.orphaned) return null;
  return (
    <Badge
      tone="red"
      semantic
      icon={<DashedCircleIcon />}
      tip={`${task.assignedAgent?.name ?? 'The assigned agent'} stopped responding; another agent may claim this task.`}
    >
      orphaned
    </Badge>
  );
}
