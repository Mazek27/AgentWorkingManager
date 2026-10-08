import { Link } from 'react-router';
import type { DeletedSubtask, TaskWithCounts, Trash } from '@awm/shared';
import { useRestoreSubtask, useRestoreTask } from '../api/queries';
import { useTick } from '../hooks/useTick';
import { btn, card, divided, mutedText } from '../lib/ui';
import { EmptyState } from './EmptyState';
import { StatusBadge } from './StatusBadge';
import { timeAgo } from '@/lib/format';
import { taskPath } from '@/lib/hrefs';

function TaskRow({ task, now }: { task: TaskWithCounts; now: number }) {
  const restore = useRestoreTask();
  const subs = task.subtaskCounts.total;
  return (
    <li className="px-4 py-3">
      <div className="flex flex-wrap items-center gap-2">
        <Link to={taskPath(task.projectId, task.id)} className="min-w-0 flex-1 break-words text-sm font-semibold hover:text-accent">
          {task.title}
        </Link>
        <StatusBadge status={task.status} />
        {subs > 0 && (
          <span className={`text-xs ${mutedText}`}>
            {task.subtaskCounts.done}/{subs} subtask{subs === 1 ? '' : 's'} done
          </span>
        )}
        <span className={`text-xs ${mutedText}`}>deleted {task.deletedAt ? timeAgo(task.deletedAt, now) : ''}</span>
        <button
          type="button"
          className={btn}
          disabled={restore.isPending}
          onClick={() => restore.mutate({ id: task.id, projectId: task.projectId })}
        >
          {restore.isPending ? 'Restoring...' : 'Restore'}
        </button>
      </div>
      {restore.error && <p className="mt-1 text-xs text-red-text">{restore.error.message}</p>}
    </li>
  );
}

function SubtaskRow({ subtask, projectId, now }: { subtask: DeletedSubtask; projectId: string; now: number }) {
  const restore = useRestoreSubtask();
  return (
    <li className="px-4 py-3">
      <div className="flex flex-wrap items-center gap-2">
        <span className="min-w-0 flex-1 break-words text-sm">
          {subtask.title}{' '}
          <span className={`text-xs ${mutedText}`}>
            in{' '}
            <Link to={taskPath(projectId, subtask.taskId)} className="text-accent-text hover:underline">
              {subtask.taskTitle}
            </Link>
          </span>
        </span>
        <span className={`text-xs ${mutedText}`}>deleted {subtask.deletedAt ? timeAgo(subtask.deletedAt, now) : ''}</span>
        <button
          type="button"
          className={btn}
          disabled={restore.isPending}
          onClick={() => restore.mutate({ id: subtask.id, taskId: subtask.taskId, projectId })}
        >
          {restore.isPending ? 'Restoring...' : 'Restore'}
        </button>
      </div>
      {restore.error && <p className="mt-1 text-xs text-red-text">{restore.error.message}</p>}
    </li>
  );
}

/** The project's trash (CONTRACT "Soft delete"): deleted tasks and deleted subtasks of live tasks, newest first. */
export function TrashList({ projectId, trash }: { projectId: string; trash: Trash }) {
  const now = useTick(30_000);
  const empty = trash.tasks.length === 0 && trash.subtasks.length === 0;
  return (
    <div className="space-y-4">
      {empty ? (
        <EmptyState title="Trash is empty" description="Deleted tasks and subtasks show up here until they are purged." />
      ) : (
        <>
          {trash.tasks.length > 0 && (
            <section aria-labelledby="trash-tasks-heading">
              <h2 id="trash-tasks-heading" className="mb-2 text-sm font-semibold">
                Tasks
              </h2>
              <ul className={`${card} ${divided} overflow-hidden`}>
                {trash.tasks.map((t) => (
                  <TaskRow key={t.id} task={t} now={now} />
                ))}
              </ul>
            </section>
          )}
          {trash.subtasks.length > 0 && (
            <section aria-labelledby="trash-subtasks-heading">
              <h2 id="trash-subtasks-heading" className="mb-2 text-sm font-semibold">
                Subtasks
              </h2>
              <ul className={`${card} ${divided} overflow-hidden`}>
                {trash.subtasks.map((s) => (
                  <SubtaskRow key={s.id} subtask={s} projectId={projectId} now={now} />
                ))}
              </ul>
            </section>
          )}
        </>
      )}
      <p className={`text-xs ${mutedText}`}>
        Deleted items are removed permanently with <code>awm purge</code> (for example <code>awm purge --older-than 30</code>).
      </p>
    </div>
  );
}
