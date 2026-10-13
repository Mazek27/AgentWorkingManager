import { Link } from 'react-router';
import type { Agent, OverviewTask, Question } from '@awm/shared';
import { agentRowStateTitle, sessionDuration, type AgentRowState } from '@/lib/agents/agents';
import { AgentControls } from '@/components/agents/AgentControls';
import { AgentPauseBadge } from '@/components/agents/AgentPauseBadge';
import { AgentRoleSelect } from '@/components/agents/AgentRoleSelect';
import { LiveDot } from '@/components/common/LiveDot';
import { RelativeTime } from '@/components/common/RelativeTime';
import { Badge } from '@/components/ui/Badge';
import { NeedsInputBadge } from '@/components/tasks/NeedsInputBadge';
import { OrphanedPill } from '@/components/tasks/OrphanedPill';
import { ProgressBar } from '@/components/ui/ProgressBar';
import { timeAgo } from '@/lib/format';
import { inboxQuestionHref, taskPath } from '@/lib/nav/hrefs';

export interface AgentRowData {
  agent: Agent;
  projectName: string;
  state: AgentRowState;
  /** The agent's current overview task (in progress preferred), if any. */
  task: OverviewTask | null;
  /** The agent's newest open question, if any. */
  question: Question | null;
}

/** Column template shared by the header and the rows (`Agent · Project · State · Current task · Session · Last seen`). */
export const AGENT_GRID = 'grid grid-cols-[180px_170px_130px_minmax(0,1fr)_100px_100px] gap-4 px-[18px]';

const STATE_UI: Record<AgentRowState, { label: string; className: string }> = {
  live: { label: 'Live', className: 'text-green-deep' },
  waiting: { label: 'Waiting on you', className: 'text-purple-text' },
  idle: { label: 'Idle', className: 'text-amber-text' },
  stale: { label: 'Stale', className: 'text-red-text' },
};

/** Where a row click goes: the Inbox for a waiting agent, else its task, else its project. */
export function agentRowHref({ agent, state, task, question }: AgentRowData): string {
  if (state === 'waiting' && question) return inboxQuestionHref(question.id);
  if (task) return taskPath(task.projectId, task.id);
  return `/projects/${agent.projectId}`;
}

/**
 * One agents-table row: a stretched `Link` (`absolute inset-0`, so the whole row navigates) under the cells, and the
 * role select and the Pause / Stop controls above it (`relative z-10`; a control cannot sit inside a link). A paused
 * or stopping agent gets a badge next to its name (CONTRACT "Agent pause and stop"). Cells: name (+ role select, session label), project, state (dot + coloured label), current task
 * (title, `orphaned` / `blocked` chip, `Asked: ...` line or the subtask progress), session length, last seen.
 * Stale rows are muted; removed rows (cleanup, shown via "Show removed") are dimmed with a `removed` badge.
 */
export function AgentRow({ row, now }: { row: AgentRowData; now: number }) {
  const { agent, projectName, state, task, question } = row;
  const ui = STATE_UI[state];
  const stale = state === 'stale';
  const removed = agent.removedAt !== null;
  const asked = question ? <span className="truncate text-[13px] text-purple-text">Asked: {question.question}</span> : null;
  return (
    <div
      className={`${AGENT_GRID} relative items-center border-b border-divider py-3.5 transition-colors last:border-b-0 hover:bg-accent-row ${
        removed ? 'opacity-60' : ''
      } ${
        stale || removed ? 'text-muted' : ''
      }`}
    >
      <Link to={agentRowHref(row)} aria-label={`Open ${agent.name}`} className="absolute inset-0" />
      <span className="min-w-0">
        <span className="flex items-center gap-2">
          <span className="truncate font-semibold">{agent.name}</span>
          <span className="relative z-10">
            <AgentRoleSelect agent={agent} />
          </span>
          <AgentPauseBadge agent={agent} now={now} />
          {agent.removedAt && (
            <Badge tone="neutral" tip={`Removed from the list ${timeAgo(agent.removedAt, now)}`}>
              removed
            </Badge>
          )}
        </span>
        {agent.sessionLabel && <span className="block truncate font-mono text-xs text-muted">{agent.sessionLabel}</span>}
      </span>
      <span className={`truncate ${stale ? '' : 'text-fg-body'}`}>{projectName}</span>
      <span className="flex min-w-0 flex-col items-start gap-1.5">
        <span className={`flex items-center gap-2 font-semibold ${ui.className}`}>
          <LiveDot state={state} label={agentRowStateTitle(agent, state, now)} emphasis />
          {ui.label}
        </span>
        <AgentControls agent={agent} compact className="relative z-10" />
      </span>
      <span className="flex min-w-0 flex-col gap-1">
        {task ? (
          <>
            <span className="flex flex-wrap items-center gap-2">
              <span className="truncate">{task.title}</span>
              <OrphanedPill task={task} />
              {task.status === 'blocked' && !task.orphaned && (
                <Badge tone="amber" semantic dot="amber" tip="Blocked: waiting on a dependency or a decision">
                  blocked
                </Badge>
              )}
              <NeedsInputBadge count={task.openQuestions} />
            </span>
            {asked ??
              (task.status === 'in_progress' && task.subtaskCounts.total > 0 ? (
                <ProgressBar counts={task.subtaskCounts} className="max-w-[220px]" />
              ) : null)}
          </>
        ) : (
          (asked ?? <span className="text-muted">no task</span>)
        )}
      </span>
      <span className={state === 'live' || state === 'waiting' ? 'text-fg-body' : 'text-muted'}>{sessionDuration(agent, now)}</span>
      <RelativeTime iso={agent.lastSeenAt} now={now} className="text-muted" />
    </div>
  );
}
