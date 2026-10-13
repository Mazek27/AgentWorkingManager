import type { OverviewGroup, OverviewTask, Question } from '@awm/shared';
import { Link } from 'react-router';
import { ProgressBar } from '@/components/ui/ProgressBar';
import { AgentIdleBadge } from '@/components/tasks/AgentIdleBadge';
import { NeedsInputBadge } from '@/components/tasks/NeedsInputBadge';
import { PrRollupChip } from '@/components/tasks/PrRollupChip';
import { OrphanedPill } from '@/components/tasks/OrphanedPill';
import { agentState } from '@/lib/agents/agents';
import { inboxQuestionHref, taskHref } from '@/lib/nav/hrefs';

/** The newest open question of a needs-input row: its id is the needs-input chip's link target. */
export type RowQuestion = Pick<Question, 'id' | 'question' | 'askedByName' | 'createdAt'>;

/**
 * One row of an Overview section (V01 grammar: `padding 10px 16px`, 13px): mono task key, title (flex-1, truncated,
 * links to the task), a 120px progress bar when the task has subtasks, at most one Alert chip (`orphaned` >
 * `needs input` > `agent idle`, blocked rows only for idle), then the PR rollup State chip. The needs-input chip links
 * to the question in the Inbox when it is known. Hook-free so it renders statically (tests).
 */
export function OverviewTaskRow({
  task,
  group,
  question = null,
  now,
}: {
  task: OverviewTask;
  group: OverviewGroup;
  /** Needs-input rows: the task's newest open question (the chip links to it). */
  question?: RowQuestion | null;
  now: number;
}) {
  const { subtaskCounts: c, assignedAgent } = task;
  const needsInput = group === 'needs_input';
  const idle = group === 'blocked' && assignedAgent && agentState(assignedAgent, now) === 'idle' ? assignedAgent : null;
  const needsInputChip = <NeedsInputBadge count={task.openQuestions} />;
  // One Alert per row: orphaned > needs input > agent idle.
  const alert = task.orphaned ? (
    <OrphanedPill task={task} />
  ) : needsInput ? (
    question ? (
      <Link to={inboxQuestionHref(question.id)} className="shrink-0">
        {needsInputChip}
      </Link>
    ) : (
      needsInputChip
    )
  ) : idle ? (
    <AgentIdleBadge agent={idle} now={now} />
  ) : null;
  return (
    <li className="flex items-center gap-2.5 px-4 py-2.5 text-[13px]">
      {task.key && <span className="shrink-0 font-mono text-[11px] text-muted">{task.key}</span>}
      <Link to={taskHref(task)} className="min-w-0 flex-1 truncate hover:underline">
        {task.title}
      </Link>
      {c.total > 0 && <ProgressBar counts={c} className="w-[120px] shrink-0" />}
      {alert}
      {task.prCount > 0 && <PrRollupChip state={task.prState} checks={task.prChecks} />}
    </li>
  );
}
