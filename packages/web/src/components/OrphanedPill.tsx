import type { TaskWithCounts } from '@awm/shared';

/**
 * Rose "orphaned" pill for an open task whose agent the server marked stale (`task.orphaned`):
 * any other agent may claim it (CONTRACT "Agent staleness").
 */
export function OrphanedPill({ task }: { task: Pick<TaskWithCounts, 'orphaned' | 'assignedAgent'> }) {
  if (!task.orphaned) return null;
  return (
    <span
      className="whitespace-nowrap rounded-full bg-rose-100 px-2 py-0.5 text-xs font-medium text-rose-800 dark:bg-rose-950 dark:text-rose-200"
      title={`${task.assignedAgent?.name ?? 'The assigned agent'} stopped responding; another agent may claim this task.`}
    >
      orphaned
    </span>
  );
}
