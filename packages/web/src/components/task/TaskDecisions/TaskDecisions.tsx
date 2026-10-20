import { Link } from 'react-router';
import { useDecisions } from '@/api/queries';
import type { TaskDetail } from '@/api/queries/taskDetail';
import { MutationError } from '@/components/common/MutationError';
import { DecisionDialogs, useDecisionDialogs } from '@/components/decisions/DecisionDialogs';
import { DecisionRow } from '@/components/decisions/DecisionRow';
import { TaskSection } from '@/components/task/TaskSection';
import { Card } from '@/components/ui/Card';
import { projectTabHref } from '@/lib/nav/nav';
import { visibleDecisions } from '@/lib/projects/decisions';

/**
 * "Decisions from this task": the decisions (ADRs) whose `taskId` is this task, newest first, with the same actions
 * as on the Notes tab (Accept / Reject a proposal, Supersede, Edit) and a link to the whole log. Hidden while there
 * are none.
 */
export function TaskDecisions({
  task,
  readOnly = false,
  now = Date.now(),
}: {
  task: TaskDetail;
  readOnly?: boolean;
  now?: number;
}) {
  const decisions = useDecisions(task.projectId, task.id);
  const dialogs = useDecisionDialogs();
  if (decisions.error) return <MutationError error={decisions.error} prefix="Could not load the decisions: " />;
  const shown = visibleDecisions(decisions.data ?? [], 'all');
  if (shown.length === 0) return null;

  return (
    <TaskSection
      headingId="task-decisions-heading"
      title="Decisions from this task"
      actions={
        <Link
          to={`${projectTabHref(task.projectId, 'notes')}#decisions`}
          className="text-[13px] text-accent-text underline-offset-2 hover:underline"
        >
          All decisions
        </Link>
      }
    >
      <Card className="overflow-hidden">
        <ul aria-label="Decisions from this task" className="divide-y divide-divider px-4">
          {shown.map((d) => (
            <DecisionRow
              key={d.id}
              decision={d}
              now={now}
              showTask={false}
              readOnly={readOnly}
              actions={dialogs.actionsFor(d)}
            />
          ))}
        </ul>
      </Card>
      <DecisionDialogs projectId={task.projectId} state={dialogs} />
    </TaskSection>
  );
}
