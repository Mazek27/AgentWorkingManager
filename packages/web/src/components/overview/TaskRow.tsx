import type { Agent, OverviewGroup, OverviewTask, Question } from '@awm/shared';
import { Link } from 'react-router';
import { agentState, agentStateTitle } from '../../lib/format';
import { shortAgo } from '../../lib/overview';
import { btnGhostPurple } from '../../lib/ui';
import { LiveDot } from '../LiveDot';
import { ProgressBar } from '../ProgressBar';
import { taskHref } from '../TaskCard';
import { Chip } from '../ui/Chip';

/** The newest open question of a needs-input row: its text, the Answer link target, the asker and the age. */
export type RowQuestion = Pick<Question, 'id' | 'question' | 'askedByName' | 'createdAt'>;
/** The agent whose dot / name / age sit at the right of a row. */
export type RowAgent = Pick<Agent, 'name' | 'lastSeenAt' | 'staleAt'>;

/** `dot + name · 4m` (idle dots are amber here: idleness needs attention on the Overview). */
function AgentMeta({
  agent,
  name,
  at,
  now,
}: {
  agent: RowAgent | null | undefined;
  name: string | null | undefined;
  at: string | null | undefined;
  now: number;
}) {
  const label = name ?? agent?.name;
  if (!label) return null;
  const when = at ?? agent?.lastSeenAt;
  return (
    <span className="inline-flex items-center gap-1.5 whitespace-nowrap text-[13px] text-muted">
      {agent && <LiveDot state={agentState(agent, now)} title={agentStateTitle(agent, now)} emphasis />}
      <span>
        {label}
        {when ? ` · ${shortAgo(when, now)}` : ''}
      </span>
    </span>
  );
}

/**
 * One row of an Overview section (`padding 12px 16px`, wraps at narrow widths): project name / title (/ the quoted
 * question), then the group's extras: the "Answer" ghost button → `/inbox?question=<id>` on needs-input rows,
 * the `agent idle` chip on blocked rows, a 140px progress bar on in-progress rows; `agent dot + name · age` on all.
 * Hook-free so it renders statically (tests).
 */
export function TaskRow({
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
  return (
    <li className="flex flex-wrap items-center gap-3 px-4 py-3">
      <Link to={taskHref(task)} className="group flex min-w-0 flex-[1_1_280px] flex-col gap-0.5">
        <span className="truncate text-xs text-muted">{task.projectName}</span>
        <span className="font-semibold break-words group-hover:underline">{task.title}</span>
        {needsInput && question && (
          <span className="text-[13px] text-fg-body" title={question.question}>
            “{question.question}”
          </span>
        )}
      </Link>
      {group === 'in_progress' && c.total > 0 && <ProgressBar done={c.done} total={c.total} className="w-[140px]" />}
      {idle && (
        <Chip tone="amber" title={`${idle.name} has not called the server for ${shortAgo(idle.lastSeenAt, now)}`}>
          agent idle
        </Chip>
      )}
      {task.orphaned && (
        <Chip
          tone="red"
          title={`${assignedAgent?.name ?? 'The assigned agent'} stopped responding; another agent may claim this task.`}
        >
          orphaned
        </Chip>
      )}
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
        <Link to={`/inbox?question=${encodeURIComponent(question.id)}`} className={btnGhostPurple}>
          Answer
        </Link>
      )}
    </li>
  );
}
