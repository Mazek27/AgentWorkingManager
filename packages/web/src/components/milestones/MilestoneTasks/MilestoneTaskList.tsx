import type { MilestoneWithCounts } from '@awm/shared';
import { useMemo } from 'react';
import { Link } from 'react-router';
import { useMilestoneTasks } from '@/api/queries';
import { MutationError } from '@/components/common/MutationError';
import { RowsSkeleton } from '@/components/common/RowsSkeleton';
import { MilestoneBurnDown } from '@/components/milestones/MilestoneBurnDown';
import { MilestoneTaskRow } from '@/components/milestones/MilestoneTaskRow';
import { Button } from '@/components/ui/Button';
import { Tip } from '@/components/ui/Tooltip';
import { milestoneTasksHref } from '@/lib/nav/hrefs';
import { flattenTaskPages } from '@/lib/tasks/taskPages';

/**
 * The inline tasks panel of an expanded milestone row: "Tasks (N)" header with a List link, one `MilestoneTaskRow` per
 * task, a "N more tasks" footer with "Load more" while there is a next cursor, and the burn-down disclosure.
 */
export function MilestoneTaskList({
  id,
  projectId,
  milestone,
}: {
  id: string;
  projectId: string;
  milestone: MilestoneWithCounts;
}) {
  const tasks = useMilestoneTasks(projectId, milestone.id, true);
  const items = useMemo(() => flattenTaskPages(tasks.data?.pages), [tasks.data]);
  const total = milestone.taskCounts.total;
  const more = Math.max(total - items.length, 0);
  return (
    <div id={id} className="mt-1 rounded-[10px] border border-line bg-bg">
      <div className="flex items-center justify-between gap-2 border-b border-divider px-3.5 py-2 text-xs font-semibold text-muted">
        <span>Tasks ({total})</span>
        <Tip content="Open the List tab filtered by this milestone">
          <Link
            to={milestoneTasksHref(projectId, milestone.id)}
            className="font-normal text-accent-text underline-offset-2 hover:underline"
          >
            Open in List
          </Link>
        </Tip>
      </div>
      {tasks.isPending && (
        <div className="px-3.5 py-2">
          <RowsSkeleton rows={3} className="py-0" />
        </div>
      )}
      <MutationError error={tasks.error} />
      {tasks.data && items.length === 0 && <p className="px-3.5 py-2 text-xs text-muted">No tasks.</p>}
      {items.length > 0 && (
        <ul>
          {items.map((t) => (
            <MilestoneTaskRow key={t.id} task={t} />
          ))}
        </ul>
      )}
      {tasks.hasNextPage && (
        <div className="flex items-center gap-2 border-t border-divider px-3.5 pb-2 pt-1.5 text-xs text-muted">
          <span>
            {more} more {more === 1 ? 'task' : 'tasks'} on page {(tasks.data?.pages.length ?? 1) + 1} of the milestone
          </span>
          <Button
            variant="link"
            disabled={tasks.isFetchingNextPage}
            onClick={() => void tasks.fetchNextPage({ cancelRefetch: false })}
          >
            {tasks.isFetchingNextPage ? 'Loading...' : 'Load more'}
          </Button>
        </div>
      )}
      {total > 0 && <MilestoneBurnDown projectId={projectId} milestone={milestone} />}
    </div>
  );
}
