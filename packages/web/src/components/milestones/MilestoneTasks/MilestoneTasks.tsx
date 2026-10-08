import { useState } from 'react';
import type { MilestoneWithCounts } from '@awm/shared';
import { Button } from '@/components/ui/Button';
import { MilestoneTaskList } from './MilestoneTaskList';

/**
 * Expand toggle ("Tasks (N)") of a milestone row; the task list (10 per page, "Load more") mounts, and so
 * fetches, only while it is open.
 */
export function MilestoneTasks({
  projectId,
  milestone,
  defaultOpen = false,
}: {
  projectId: string;
  milestone: MilestoneWithCounts;
  defaultOpen?: boolean;
}) {
  const [open, setOpen] = useState(defaultOpen);
  const listId = `milestone-tasks-${milestone.id}`;
  return (
    <div className="px-3.5 pb-2.5">
      <Button variant="link" aria-expanded={open} aria-controls={listId} onClick={() => setOpen((o) => !o)}>
        {open ? '▾' : '▸'} Tasks ({milestone.taskCounts.total})
      </Button>
      {open && <MilestoneTaskList id={listId} projectId={projectId} milestoneId={milestone.id} />}
    </div>
  );
}
