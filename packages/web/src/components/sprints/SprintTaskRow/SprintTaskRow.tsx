import type { TaskCard } from '@awm/shared';
import { Link } from 'react-router';
import { StatusBadge } from '@/components/common/StatusBadge';
import { UnestimatedChip } from '@/components/sprints/UnestimatedChip';
import { TaskChips } from '@/components/tasks/TaskChips';
import { TaskKey } from '@/components/tasks/TaskKey';
import { taskHref } from '@/lib/nav/hrefs';

/** A task of the active sprint: key, title (link to the task), `unestimated` alert for open tasks, then the chips in family order with the status in the State slot (`P0 · Todo · est M · board`). */
export function SprintTaskRow({ task }: { task: TaskCard }) {
  return (
    <li>
      <Link to={taskHref(task)} className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1 py-2 hover:bg-bg">
        {task.key && <TaskKey task={task} className="text-[11px]" />}
        <span className="min-w-0 flex-1 basis-40 truncate text-[13px] font-semibold text-fg">{task.title}</span>
        {task.status !== 'done' && task.estimate == null && <UnestimatedChip />}
        <TaskChips task={task} state={<StatusBadge status={task.status} />} />
      </Link>
    </li>
  );
}
