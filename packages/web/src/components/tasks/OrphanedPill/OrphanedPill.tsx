import type { TaskWithCounts } from '@awm/shared';
import { Chip } from '@/components/ui/Chip';

/**
 * Red "orphaned" chip for an open task whose agent the server marked stale (`task.orphaned`):
 * any other agent may claim it (CONTRACT "Agent staleness").
 */
export function OrphanedPill({ task }: { task: Pick<TaskWithCounts, 'orphaned' | 'assignedAgent'> }) {
  if (!task.orphaned) return null;
  return (
    <Chip
      tone="red"
      semantic
      title={`${task.assignedAgent?.name ?? 'The assigned agent'} stopped responding; another agent may claim this task.`}
    >
      orphaned
    </Chip>
  );
}
