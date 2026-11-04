import type { Agent, OverviewSummaryTask, Question } from '@awm/shared';
import { Link } from 'react-router';
import { AgentControls } from '@/components/agents/AgentControls';
import { AgentPauseBadge } from '@/components/agents/AgentPauseBadge';
import { AgentRoleSelect } from '@/components/agents/AgentRoleSelect';
import { AgentToolCalls } from '@/components/agents/AgentToolCalls';
import { LiveDot } from '@/components/common/LiveDot';
import { RelativeTime } from '@/components/common/RelativeTime';
import { NeedsInputBadge } from '@/components/tasks/NeedsInputBadge';
import { OrphanedPill } from '@/components/tasks/OrphanedPill';
import { Badge } from '@/components/ui/Badge';
import { ProgressBar } from '@/components/ui/ProgressBar';
import { WorkingPill } from '@/components/ui/WorkingPill';
import { agentPhase, showsWorkingPill } from '@/lib/agents/agentPhase';
import { type AgentRowState, agentRowStateTitle, sessionDuration } from '@/lib/agents/agents';
import { timeAgo } from '@/lib/format';
import { inboxQuestionHref, taskPath } from '@/lib/nav/hrefs';

export interface AgentRowData {
  agent: Agent;
  projectName: string;
  state: AgentRowState;
  /** The agent's current overview task (in progress preferred), if any. */
  task: OverviewSummaryTask | null;
  /** The agent's newest open question, if any. */
  question: Question | null;
}

/** Column template shared by the header and the rows (`Agent · Project · State · Current task · Session · Last seen`). */
export const AGENT_GRID = 'grid grid-cols-[200px_120px_130px_minmax(0,1fr)_90px_90px] gap-4 px-[18px]';

const STATE_UI: Record<AgentRowState, { label: string; className: string }> = {
  live: { label: 'Live', className: 'text-green-deep' },
  waiting: { label: 'Waiting on you', className: 'text-purple-text' },
  idle: { label: 'Idle', className: 'text-amber-text' },
  stale: { label: 'Stale', className: 'text-red-text' },
};

/**
 * Pause / Stop of a row (design V06-Agents: the state cell is a dot and a word only). On a pointer that can hover
 * they float over the right end of the row (Session / Last seen) and show on row hover or keyboard focus; on a touch
 * screen they stay stacked under the state word.
 */
const ROW_CONTROLS =
  'relative z-10 [@media(hover:hover)]:absolute [@media(hover:hover)]:right-[18px] [@media(hover:hover)]:top-1/2 [@media(hover:hover)]:-translate-y-1/2 [@media(hover:hover)]:rounded-md [@media(hover:hover)]:bg-accent-row [@media(hover:hover)]:pl-2 [@media(hover:hover)]:opacity-0 [@media(hover:hover)]:transition-opacity [@media(hover:hover)]:group-hover:opacity-100 [@media(hover:hover)]:focus-within:opacity-100';

/** A subagent's name `parent/sub-id`: the parent as the name, the sub id on the mono second line (design `.sess`). */
export function splitAgentName(name: string): { name: string; sub: string | null } {
  const i = name.indexOf('/');
  return i > 0 && i < name.length - 1 ? { name: name.slice(0, i), sub: name.slice(i + 1) } : { name, sub: null };
}

/**
 * Split a name for a middle ellipsis: the head truncates, the tail stays visible, so `worker-buildbox-1` and
 * `worker-buildbox-2` read `worker-buildb…-1` / `…-2` in a narrow cell instead of the same `worker-buildb…`. The tail
 * is the part from the last `-` / `_` / `.` / `:` when it is at most 8 characters, else the last 6 characters; short
 * names (12 characters or fewer) are not split. Head + tail is always the whole name (the text stays complete).
 */
export function splitNameTail(name: string): { head: string; tail: string } {
  if (name.length <= 12) return { head: name, tail: '' };
  const sep = Math.max(name.lastIndexOf('-'), name.lastIndexOf('_'), name.lastIndexOf('.'), name.lastIndexOf(':'));
  const cut = sep > 0 && name.length - sep <= 8 ? sep : name.length - 6;
  return { head: name.slice(0, cut), tail: name.slice(cut) };
}

/** Where a row click goes: the Inbox for a waiting agent, else its task, else its project. */
export function agentRowHref({ agent, state, task, question }: AgentRowData): string {
  if (state === 'waiting' && question) return inboxQuestionHref(question.id);
  if (task) return taskPath(task.projectId, task.id);
  return `/projects/${agent.projectId}`;
}

/**
 * One agents-table row: a stretched `Link` (`absolute inset-0`, so the whole row navigates) under the cells, and the
 * role select and the Pause / Stop controls above it (`relative z-10`; a control cannot sit inside a link). A paused
 * or stopping agent gets a badge next to its name (CONTRACT "Agent pause and stop"). Cells: name (middle ellipsis via `splitNameTail`, + role select, session label), project, state (dot + coloured label), current task
 * (title truncated before its `orphaned` / `blocked` / needs-input chips on one line, `Asked: ...` line or the subtask progress,
 * then the folded live tool-call trace when the project has it on), session length, last seen. The
 * Pause / Stop controls are revealed on row hover (`ROW_CONTROLS`).
 * Stale rows are muted; removed rows (cleanup, shown via "Show removed") are dimmed with a `removed` badge.
 */
export function AgentRow({ row, now }: { row: AgentRowData; now: number }) {
  const { agent, projectName, state, task, question } = row;
  const ui = STATE_UI[state];
  const stale = state === 'stale';
  const removed = agent.removedAt !== null;
  const { name, sub } = splitAgentName(agent.name);
  const { head, tail } = splitNameTail(name);
  const sessionLine = [sub, agent.sessionLabel].filter(Boolean).join(' · ');
  const asked = question ? <span className="truncate text-xs text-purple-text">Asked: {question.question}</span> : null;
  return (
    <div
      className={`${AGENT_GRID} group relative items-center border-b border-divider py-3 transition-colors last:border-b-0 hover:bg-accent-row ${
        removed ? 'opacity-60' : ''
      } ${stale || removed ? 'text-muted' : ''}`}
    >
      <Link to={agentRowHref(row)} aria-label={`Open ${agent.name}`} className="absolute inset-0" />
      <span className="min-w-0">
        <span className="flex items-center gap-2">
          <span className="flex min-w-0 font-semibold">
            <span className="truncate">{head}</span>
            {tail && <span className="shrink-0 whitespace-pre">{tail}</span>}
          </span>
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
        {sessionLine && <span className="block truncate font-mono text-[11px] text-muted">{sessionLine}</span>}
      </span>
      <span className={`truncate ${stale ? '' : 'text-fg-body'}`}>{projectName}</span>
      <span className="flex min-w-0 flex-col items-start gap-1.5">
        <span className={`flex items-center gap-2 font-semibold ${ui.className}`}>
          <LiveDot state={state} label={agentRowStateTitle(agent, state, now)} emphasis seenAt={agent.lastSeenAt} />
          {ui.label}
        </span>
        <AgentControls agent={agent} compact className={ROW_CONTROLS} />
      </span>
      <span className="flex min-w-0 flex-col gap-1">
        {task ? (
          <>
            <span className="flex min-w-0 items-center gap-2">
              <span className="min-w-0 truncate">{task.title}</span>
              <span className="flex shrink-0 items-center gap-2 empty:hidden">
                <OrphanedPill task={task} />
                {task.status === 'blocked' && !task.orphaned && (
                  <Badge tone="amber" semantic dot="amber" tip="Blocked: waiting on a dependency or a decision">
                    blocked
                  </Badge>
                )}
                <NeedsInputBadge count={task.openQuestions} />
              </span>
            </span>
            {showsWorkingPill(agent, task, now) && (
              <WorkingPill size="sm" className="self-start" label={agentPhase(agent, task, now).label} />
            )}
            {asked ??
              (task.status === 'in_progress' && task.subtaskCounts.total > 0 ? (
                <ProgressBar counts={task.subtaskCounts} className="w-[160px]" />
              ) : null)}
          </>
        ) : (
          (asked ?? <span className="text-muted">no task</span>)
        )}
        {!stale && !removed && (
          <AgentToolCalls agentId={agent.id} projectId={agent.projectId} className="relative z-10" />
        )}
      </span>
      <span className="text-xs text-muted">{sessionDuration(agent, now)}</span>
      <RelativeTime iso={agent.lastSeenAt} now={now} className="text-xs text-muted" />
    </div>
  );
}
