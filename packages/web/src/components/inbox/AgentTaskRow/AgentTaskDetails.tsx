import { Link } from 'react-router';
import { useProject, useTask, useUpdateTask } from '@/api/queries';
import { Loading } from '@/components/common/Loading';
import { MutationError } from '@/components/common/MutationError';
import { LatestNoteCard } from '@/components/inbox/LatestNoteCard';
import { SubtaskProgressCard } from '@/components/inbox/SubtaskProgressCard';
import { ReviewPanel } from '@/components/task/ReviewPanel';
import { Button, buttonVariants } from '@/components/ui/Button';
import { Eyebrow } from '@/components/ui/Eyebrow';
import { taskPath } from '@/lib/nav/hrefs';

const STEP_MARK: Record<string, string> = { done: '✓', in_progress: '●', blocked: '!', todo: '○' };

/**
 * Unfolded body of an Agent Inbox row: the last 3 steps (most recently touched subtasks), the subtask progress, the
 * latest note and the actions: the review panel (Approve / Send back, the same mutations as the To review tab) for
 * tasks in review, Release for orphaned or stale-agent tasks, Open always.
 */
export function AgentTaskDetails({
  taskId,
  projectId,
  releasable,
}: {
  taskId: string;
  projectId: string;
  releasable: boolean;
}) {
  const task = useTask(taskId);
  const project = useProject(projectId);
  const release = useUpdateTask();
  const t = task.data;
  if (task.isPending) return <Loading />;
  if (!t) return <MutationError error={task.error} />;
  const steps = t.subtasks
    .filter((s) => !s.deletedAt)
    .sort((a, b) => (a.updatedAt < b.updatedAt ? 1 : -1))
    .slice(0, 3);
  return (
    <div className="flex flex-col gap-3 px-5 pb-4 pt-1">
      <div className="flex flex-col gap-1.5">
        <Eyebrow as="div">Last steps</Eyebrow>
        {steps.length === 0 ? (
          <p className="text-sm text-muted">No subtasks.</p>
        ) : (
          <ul aria-label="Last steps" className="flex flex-col gap-1 text-[13px]">
            {steps.map((s) => (
              <li key={s.id} className="flex min-w-0 items-baseline gap-2">
                <span aria-hidden="true" className="w-3 shrink-0 text-center text-muted">
                  {STEP_MARK[s.status] ?? '○'}
                </span>
                <span className="min-w-0 truncate">{s.title}</span>
                <span className="shrink-0 text-xs text-muted">{s.status.replace('_', ' ')}</span>
              </li>
            ))}
          </ul>
        )}
      </div>
      <SubtaskProgressCard task={t} />
      <LatestNoteCard task={t} />
      {t.status === 'in_review' && <ReviewPanel key={t.id} task={t} project={project.data} />}
      <MutationError error={release.error} />
      <div className="flex flex-wrap items-center gap-2">
        <Link to={taskPath(projectId, taskId)} className={buttonVariants({ variant: 'secondary' })}>
          Open
        </Link>
        {releasable && (
          <Button
            variant="danger"
            disabled={release.isPending}
            onClick={() => release.mutate({ id: taskId, projectId, patch: { assignedAgentId: null } })}
          >
            Release
          </Button>
        )}
      </div>
    </div>
  );
}
