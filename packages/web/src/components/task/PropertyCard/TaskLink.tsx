import type { TaskRef } from '@awm/shared';
import { Link } from 'react-router';
import { Tip } from '@/components/ui/Tooltip';
import { taskPath } from '@/lib/nav/hrefs';
import { statusLabel } from '@/lib/tasks/status';

/**
 * Link to a task. Default: the title. With `showKey`: the task key in mono xs muted (hover accent), falling back to the
 * title when the ref has no key; the full title stays in a tooltip.
 */
export function TaskLink({
  projectId,
  task,
  showKey = false,
}: {
  projectId: string;
  task: TaskRef;
  showKey?: boolean;
}) {
  const to = taskPath(projectId, task.id);
  const status = <span className="sr-only"> ({statusLabel(task.status)})</span>;
  if (!showKey) {
    return (
      <Link to={to} className="min-w-0 break-words text-right hover:text-accent hover:underline">
        {task.title}
        {status}
      </Link>
    );
  }
  const key = task.key;
  return (
    <Tip content={task.title}>
      <Link
        to={to}
        className={
          key
            ? 'shrink-0 font-mono text-xs text-muted hover:text-accent hover:underline'
            : 'min-w-0 break-words text-right hover:text-accent hover:underline'
        }
      >
        {key ? <span data-task-key>{key}</span> : task.title}
        {key && <span className="sr-only"> {task.title}</span>}
        {status}
      </Link>
    </Tip>
  );
}
