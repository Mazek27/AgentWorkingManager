import { useMemo } from 'react';
import { Link } from 'react-router';
import { useMilestoneTasks } from '@/api/queries';
import { Loading } from '@/components/common/Loading';
import { MutationError } from '@/components/common/MutationError';
import { StatusBadge } from '@/components/common/StatusBadge';
import { TaskChips } from '@/components/tasks/TaskChips';
import { Button } from '@/components/ui/Button';
import { Tip } from '@/components/ui/Tooltip';
import { taskHref } from '@/lib/nav/hrefs';
import { flattenTaskPages } from '@/lib/tasks/taskPages';
import { cn } from '@/lib/utils';

/** The open task list of a milestone row: status badge + linked title + `TaskChips` per task (archived dimmed), "Load more". */
export function MilestoneTaskList({ id, projectId, milestoneId }: { id: string; projectId: string; milestoneId: string }) {
  const tasks = useMilestoneTasks(projectId, milestoneId, true);
  const items = useMemo(() => flattenTaskPages(tasks.data?.pages), [tasks.data]);
  return (
    <div id={id} className="mt-1.5 flex flex-col gap-1.5">
      {tasks.isPending && <Loading />}
      <MutationError error={tasks.error} />
      {tasks.data && items.length === 0 && <p className="text-xs text-muted">No tasks.</p>}
      {items.length > 0 && (
        <ul className="flex flex-col gap-1">
          {items.map((t) => (
            <li key={t.id} className={cn('flex items-center gap-2 text-sm', t.archivedAt && 'opacity-60')}>
              <StatusBadge status={t.status} />
              <Tip content={t.title}>
                <Link to={taskHref(t)} className="min-w-0 truncate hover:underline">
                  {t.title}
                </Link>
              </Tip>
              <span className="flex shrink-0 flex-wrap items-center gap-1">
                <TaskChips task={t} />
              </span>
            </li>
          ))}
        </ul>
      )}
      {tasks.hasNextPage && (
        <Button
          variant="link"
          className="self-start"
          disabled={tasks.isFetchingNextPage}
          onClick={() => void tasks.fetchNextPage({ cancelRefetch: false })}
        >
          {tasks.isFetchingNextPage ? 'Loading...' : 'Load more'}
        </Button>
      )}
    </div>
  );
}
