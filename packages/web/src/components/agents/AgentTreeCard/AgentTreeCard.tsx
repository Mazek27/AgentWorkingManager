import type { Agent } from '@awm/shared';
import type { ReactNode } from 'react';
import { Link } from 'react-router';
import { AgentPauseBadge } from '@/components/agents/AgentPauseBadge';
import { type AgentRowData, agentRowHref } from '@/components/agents/AgentRow';
import { LiveDot } from '@/components/common/LiveDot';
import { RelativeTime } from '@/components/common/RelativeTime';
import { Badge } from '@/components/ui/Badge';
import { cardVariants } from '@/components/ui/Card';
import { NumberTicker } from '@/components/ui/NumberTicker';
import { WorkingPill } from '@/components/ui/WorkingPill';
import { agentPhase, showsWorkingPill, stepLabel } from '@/lib/agents/agentPhase';
import { agentRowStateTitle, sessionDuration } from '@/lib/agents/agents';
import { type BranchRollup, branchSummary } from '@/lib/agents/agentTree';

export const STATE_UI = {
  live: { label: 'Live', className: 'text-green-deep' },
  waiting: { label: 'Waiting on you', className: 'text-purple-text' },
  idle: { label: 'Idle', className: 'text-amber-text' },
  stale: { label: 'Stale', className: 'text-red-text' },
} as const;

const USD = { style: 'currency', currency: 'USD', minimumFractionDigits: 2, maximumFractionDigits: 2 } as const;

/** Cost of one agent (or branch) as an odometer, `$0.42`. */
export function Cost({ usd, label }: { usd: number; label: string }) {
  return (
    <span className="inline-flex items-baseline gap-1 font-mono text-[12px] text-fg-body" aria-label={label}>
      <NumberTicker value={usd} format={USD} />
    </span>
  );
}

/** `2 finished`: subagents that completed their work and were removed; their cost stays in the branch total. */
export function FinishedChip({ n }: { n: number }) {
  return (
    <Badge tone="neutral" tip="Finished subagents, included in the branch cost">
      {n} finished
    </Badge>
  );
}

export interface AgentTreeCardProps {
  row: AgentRowData;
  /** Totals of this agent and its descendants (equal to the agent's own for a leaf). */
  rollup: BranchRollup;
  /** Measured cost of this agent alone, USD. */
  ownCostUsd: number;
  now: number;
  /** The fold control of a branch (a `CollapsibleTrigger`); absent on a leaf. */
  toggle?: ReactNode;
  /** A folded branch is one line: name, state and `N agents · $cost`. */
  folded?: boolean;
  /** Finished (removed) agents of this branch that have no card of their own: shown as an `N finished` chip. */
  finished?: number;
}

/**
 * One agent in the tree: name, role, state, current task and step (WorkingPill for a live agent on open work), time
 * since registration and since the last heartbeat, own cost; a branch also shows its roll-up (`3 agents · $0.42`) in
 * the fold control. A folded branch collapses to a single line.
 */
export function AgentTreeCard({
  row,
  rollup,
  ownCostUsd,
  now,
  toggle,
  folded = false,
  finished = 0,
}: AgentTreeCardProps) {
  const { agent, state, task } = row;
  const ui = STATE_UI[state];
  const muted = state === 'stale' || agent.removedAt !== null;
  const dot = (
    <LiveDot state={state} label={agentRowStateTitle(agent, state, now)} emphasis seenAt={agent.lastSeenAt} />
  );
  if (folded) {
    return (
      <div
        data-folded="true"
        className={cardVariants({
          radius: 'board',
          className: `flex min-h-10 items-center gap-3 px-3 py-1.5 ${muted ? 'text-muted' : ''}`,
        })}
      >
        {dot}
        <span className="min-w-0 truncate font-semibold">{agent.name}</span>
        <span className={`shrink-0 text-xs font-semibold ${ui.className}`}>{ui.label}</span>
        <span className="ml-auto flex shrink-0 items-center gap-2">
          {finished > 0 && <FinishedChip n={finished} />}
          {toggle}
        </span>
      </div>
    );
  }
  const step = task ? stepLabel(task) : null;
  return (
    <div
      className={cardVariants({
        radius: 'board',
        className: `flex flex-col gap-2 px-3 py-2.5 ${muted ? 'text-muted' : ''}`,
      })}
    >
      <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1">
        {dot}
        <span className="min-w-0 max-w-full truncate font-semibold">{agent.name}</span>
        {agent.role && <Badge tone="neutral">{agent.role}</Badge>}
        <AgentPauseBadge agent={agent} now={now} />
        {agent.removedAt && <Badge tone="neutral">removed</Badge>}
        {finished > 0 && <FinishedChip n={finished} />}
        <span className={`shrink-0 text-xs font-semibold ${ui.className}`}>{ui.label}</span>
        <span className="ml-auto flex shrink-0 items-center gap-2">
          <Cost usd={ownCostUsd} label={`Cost of ${agent.name}`} />
        </span>
      </div>
      <div className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1 text-xs text-muted">
        {task ? (
          <Link to={agentRowHref(row)} className="min-w-0 max-w-full truncate text-fg-body hover:underline">
            {task.title}
            {step ? ` · ${step}` : ''}
          </Link>
        ) : (
          <span>no task</span>
        )}
        {task && showsWorkingPill(agent, task, now) && (
          <WorkingPill size="sm" label={agentPhase(agent, task, now).label} />
        )}
        {upText(agent, now) !== null && <span>{upText(agent, now)}</span>}
        <span>
          seen <RelativeTime iso={agent.lastSeenAt} now={now} format="short" />
        </span>
      </div>
      {toggle && (
        <div className="flex items-center gap-2 border-t border-divider pt-1.5 text-xs text-muted">
          <span>Branch</span>
          {toggle}
          <span className="ml-auto flex items-center gap-1">
            <Cost usd={rollup.costUsd} label={`Branch cost of ${agent.name}`} />
          </span>
        </div>
      )}
    </div>
  );
}

/** `up 2h 00m` for a live agent, `ended` for a removed one; an idle or stale agent has not ended: only `seen` then. */
function upText(agent: Parameters<typeof sessionDuration>[0] & Pick<Agent, 'removedAt'>, now: number): string | null {
  const d = sessionDuration(agent, now);
  if (d !== 'ended') return `up ${d}`;
  return agent.removedAt !== null ? d : null;
}

/** The text of a branch's fold control: `3 agents · $0.42`. */
export function branchToggleText(rollup: BranchRollup): string {
  return branchSummary(rollup);
}
