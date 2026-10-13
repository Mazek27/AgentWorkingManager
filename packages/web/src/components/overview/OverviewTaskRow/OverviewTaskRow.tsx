import type { Agent, OverviewGroup, OverviewTask, Question } from '@awm/shared';
import { Link } from 'react-router';
import { ProgressBar } from '@/components/ui/ProgressBar';
import { Button } from '@/components/ui/Button';
import { Tip } from '@/components/ui/Tooltip';
import { AgentIdleBadge } from '@/components/tasks/AgentIdleBadge';
import { NeedsInputBadge } from '@/components/tasks/NeedsInputBadge';
import { PrRollupChip } from '@/components/tasks/PrRollupChip';
import { OrphanedPill } from '@/components/tasks/OrphanedPill';
import { agentState } from '@/lib/agents/agents';
import { inboxQuestionHref, taskHref } from '@/lib/nav/hrefs';
import { AgentMeta } from './AgentMeta';

/** The newest open question of a needs-input row: its text, the Answer link target, the asker and the age. */
export type RowQuestion = Pick<Question, 'id' | 'question' | 'askedByName' | 'createdAt'>;
/** The agent whose dot / name / age sit at the right of a row. */
export type RowAgent = Pick<Agent, 'name' | 'lastSeenAt' | 'staleAt'>;

/**
 * One row of an Overview section (`padding 12px 16px`, wraps at narrow widths): project name / title (/ the quoted
 * question), then the group's extras: the "Answer" ghost button → `/inbox?question=<id>` on needs-input rows,
 * a 140px progress bar on in-progress rows, at most one Alert chip (`orphaned` > `needs input` > `agent idle`, blocked
 * rows only for idle), then the PR rollup State chip; `agent dot + name · age` on all.
 * Hook-free so it renders statically (tests).
 */
export function OverviewTaskRow({
  task,
  group,
  question = null,
  agent,
  now,
}: {
  task: OverviewTask;
  group: OverviewGroup;
  /** Needs-input rows: the task's newest open question. */
  question?: RowQuestion | null;
  /**
   * The agent at the right: the question's asker on needs-input rows (null = unknown among the overview agents,
   * so only `askedByName` shows), else the assignee. Defaults to `task.assignedAgent`.
   */
  agent?: RowAgent | null;
  now: number;
}) {
  const { subtaskCounts: c, assignedAgent } = task;
  const needsInput = group === 'needs_input';
  const rowAgent = agent === undefined ? assignedAgent : agent;
  const idle = group === 'blocked' && rowAgent && agentState(rowAgent, now) === 'idle' ? rowAgent : null;
  // One Alert per row: orphaned > needs input > agent idle.
  const alert = task.orphaned ? (
    <OrphanedPill task={task} />
  ) : needsInput ? (
    <NeedsInputBadge count={task.openQuestions} />
  ) : idle ? (
    <AgentIdleBadge agent={idle} now={now} />
  ) : null;
  return (
    <li className="flex flex-wrap items-center gap-3 px-4 py-3">
      <Link to={taskHref(task)} className="group flex min-w-0 flex-[1_1_280px] flex-col gap-0.5">
        <span className="truncate text-xs text-muted">{task.projectName}</span>
        <span className="font-semibold break-words group-hover:underline">{task.title}</span>
        {needsInput && question && (
          <Tip content={question.question}>
            <span className="text-[13px] text-fg-body">“{question.question}”</span>
          </Tip>
        )}
      </Link>
      {group === 'in_progress' && c.total > 0 && <ProgressBar counts={c} className="w-[140px]" />}
      {alert}
      {task.prCount > 0 && <PrRollupChip state={task.prState} checks={task.prChecks} />}
      {needsInput ? (
        <AgentMeta
          agent={rowAgent}
          name={rowAgent?.name ?? question?.askedByName}
          at={question?.createdAt ?? rowAgent?.lastSeenAt}
          now={now}
        />
      ) : (
        <AgentMeta agent={rowAgent} name={rowAgent?.name} at={rowAgent?.lastSeenAt} now={now} />
      )}
      {needsInput && question && (
        <Button asChild variant="ghostPurple">
          <Link to={inboxQuestionHref(question.id)}>Answer</Link>
        </Button>
      )}
    </li>
  );
}
