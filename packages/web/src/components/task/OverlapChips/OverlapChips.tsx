import { Link } from 'react-router';
import { useTaskActivity } from '@/api/queries';
import { WarningIcon } from '@/components/common/BadgeIcons';
import { Badge } from '@/components/ui/Badge';
import { taskPath } from '@/lib/nav/hrefs';
import { overlapsFromActivity, type TaskOverlap } from '@/lib/tasks/overlaps';

/** Amber "Overlap: AWM-123" chips (Alert family) for the given overlaps; the tooltip lists the shared files. */
export function OverlapChipList({ projectId, overlaps }: { projectId: string; overlaps: TaskOverlap[] }) {
  return (
    <>
      {overlaps.map((o) => (
        <Link key={o.otherTaskId} to={taskPath(projectId, o.otherTaskId)} className="rounded-full">
          <Badge
            tone="amber"
            semantic
            icon={<WarningIcon />}
            tip={`Another open task links the same files: ${o.files.join(', ') || 'see the task notes'}`}
          >
            Overlap: {o.otherKey}
          </Badge>
        </Link>
      ))}
    </>
  );
}

/**
 * File-overlap chips of the task page, derived from the task's `task.overlap_warned` activity (the same paged query
 * as the Activity card, so it refreshes with `activity.added` / `task.changed`).
 */
export function OverlapChips({
  taskId,
  projectId,
  includeDeleted = false,
}: {
  taskId: string;
  projectId: string;
  includeDeleted?: boolean;
}) {
  const feed = useTaskActivity(taskId, includeDeleted);
  const overlaps = overlapsFromActivity((feed.data?.pages ?? []).flat());
  return <OverlapChipList projectId={projectId} overlaps={overlaps} />;
}
