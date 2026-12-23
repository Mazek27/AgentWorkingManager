import { Link } from 'react-router';
import { useProject, useTask } from '@/api/queries';
import { Loading } from '@/components/common/Loading';
import { MutationError } from '@/components/common/MutationError';
import { HandoffActions } from '@/components/task/HandoffActions';
import { HandoffCard } from '@/components/task/HandoffCard';
import { ReviewPanel } from '@/components/task/ReviewPanel';
import { taskPath } from '@/lib/nav/hrefs';

/**
 * Right pane of the Inbox "To review" tab (CONTRACT "Review gate"): the task's title (linking to its page), the
 * agent's handoff and the review actions (`ReviewPanel`: approve with the DoD items, or send back with a comment).
 * `onResolved` runs after an approval or a send-back (the Inbox moves on to the next task).
 */
export function ReviewDetail({
  taskId,
  projectId,
  onResolved,
}: {
  taskId: string;
  projectId: string;
  onResolved?: () => void;
}) {
  const task = useTask(taskId);
  const project = useProject(projectId);
  const t = task.data;
  return (
    <section
      aria-label="Selected task in review"
      className="flex min-w-0 flex-[2_1_520px] flex-col px-5 py-6 md:px-8 md:py-7"
    >
      <div className="flex w-full max-w-[640px] flex-col gap-4">
        {task.isPending && <Loading />}
        <MutationError error={task.error} />
        {t && (
          <>
            <header className="flex flex-col gap-1">
              <span className="text-xs text-muted">
                {project.data?.name ?? 'Project'} · {t.assignedAgent?.name ?? 'unassigned'}
              </span>
              <h2 className="text-xl font-bold break-words">
                <Link to={taskPath(t.projectId, t.id)} className="hover:underline">
                  {t.title}
                </Link>
              </h2>
            </header>
            {t.summary ? (
              <div className="flex flex-col gap-2">
                <h3 className="text-sm font-semibold">Handoff</h3>
                <HandoffCard
                  summary={t.summary}
                  taskId={t.id}
                  footer={(view) => <HandoffActions task={t} {...view} />}
                />
              </div>
            ) : (
              <p className="text-sm text-muted">No handoff written.</p>
            )}
            {t.status === 'in_review' ? (
              <ReviewPanel key={t.id} task={t} project={project.data} onResolved={onResolved} />
            ) : (
              <p className="text-sm text-muted">This task is no longer in review.</p>
            )}
          </>
        )}
      </div>
    </section>
  );
}
