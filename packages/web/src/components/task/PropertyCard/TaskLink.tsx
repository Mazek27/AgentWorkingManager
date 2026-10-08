import type { TaskRef } from '@awm/shared';
import { Link } from 'react-router';
import { taskPath } from '@/lib/hrefs';
import { statusLabel } from '@/lib/status';

export function TaskLink({ projectId, task }: { projectId: string; task: TaskRef }) {
  return (
    <Link to={taskPath(projectId, task.id)} className="min-w-0 break-words text-right hover:text-accent hover:underline">
      {task.title}
      <span className="sr-only"> ({statusLabel(task.status)})</span>
    </Link>
  );
}
