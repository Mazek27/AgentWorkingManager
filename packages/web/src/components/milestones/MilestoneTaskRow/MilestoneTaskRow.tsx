import type { TaskCard } from '@awm/shared';
import { Link } from 'react-router';
import { StatusBadge } from '@/components/common/StatusBadge';
import { TaskChips } from '@/components/tasks/TaskChips';
import { TaskKey } from '@/components/tasks/TaskKey';
import { Tip } from '@/components/ui/Tooltip';
import { taskHref } from '@/lib/nav/hrefs';
import { cn } from '@/lib/utils';

/** One task line of the milestone tasks panel: key, linked title, `TaskChips`, status badge (archived dimmed). */
export function MilestoneTaskRow({ task }: { task: TaskCard }) {
  return (
    <li
      className={cn(
        'flex items-center gap-2.5 border-t border-divider px-3.5 py-2 text-[13px] first:border-t-0',
        task.archivedAt && 'opacity-60',
      )}
    >
      <TaskKey task={task} className="text-[11px]" />
      <Tip content={task.title}>
        <Link to={taskHref(task)} className="min-w-0 flex-1 truncate font-semibold hover:underline">
          {task.title}
        </Link>
      </Tip>
      <span className="flex shrink-0 flex-wrap items-center gap-1">
        <TaskChips task={task} />
      </span>
      <StatusBadge status={task.status} />
    </li>
  );
}
