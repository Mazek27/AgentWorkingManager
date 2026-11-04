import type { CSSProperties } from 'react';
import { Link } from 'react-router';
import type { AgentRowData } from '@/components/agents/AgentRow';
import { Cost, FinishedChip, STATE_UI } from '@/components/agents/AgentTreeCard';
import { LiveDot } from '@/components/common/LiveDot';
import { Badge } from '@/components/ui/Badge';
import { WorkingPill } from '@/components/ui/WorkingPill';
import { agentPhase, showsWorkingPill } from '@/lib/agents/agentPhase';
import { agentRowStateTitle } from '@/lib/agents/agents';
import {
  type Attention,
  agentsLabel,
  attentionChips,
  type BranchRollup,
  branchSummary,
  formatCost,
} from '@/lib/agents/agentTree';
import { cn } from '@/lib/utils';

const NODE_CLASS = 'relative flex flex-col justify-center gap-1 rounded-board border border-line bg-surface px-3 py-2';

/** A subagent shows only its sub id: `parent/sub-a1b2c3d4` becomes `sub-a1b2c3d4`. */
export function flowNodeName(name: string, isSub: boolean): string {
  if (!isSub) return name;
  const i = name.lastIndexOf('/');
  return i >= 0 ? name.slice(i + 1) : name;
}

function AttentionChips({ attention }: { attention?: Attention }) {
  if (!attention) return null;
  return (
    <>
      {attentionChips(attention).map((c) => (
        <Badge key={c.kind} tone={c.kind === 'waiting' ? 'purple' : 'red'} className="shrink-0">
          {c.label}
        </Badge>
      ))}
    </>
  );
}

function FoldKnob({
  name,
  folded,
  count,
  onToggle,
}: {
  name: string;
  folded: boolean;
  count?: number;
  onToggle?: () => void;
}) {
  return (
    <button
      type="button"
      onClick={onToggle}
      aria-label={`${folded ? 'Expand' : 'Fold'} the branch of ${name}`}
      aria-expanded={!folded}
      className="absolute -right-3 top-1/2 flex size-6 -translate-y-1/2 items-center justify-center rounded-full border border-line bg-surface text-[11px] font-semibold text-fg-body hover:bg-surface-hover"
    >
      {folded && count !== undefined ? count : folded ? '›' : '‹'}
    </button>
  );
}

export interface AgentFlowNodeProps {
  row: AgentRowData;
  ownCostUsd: number;
  /** Present on a parent: totals of the branch. */
  rollup?: BranchRollup;
  /** Finished (removed) subagents without a node of their own. */
  finished?: number;
  /** Waiting / stale agents among the descendants (shown also when folded). */
  attention?: Attention;
  now: number;
  folded?: boolean;
  /** Present on a parent: the fold knob toggles the branch. */
  onToggle?: () => void;
  style?: CSSProperties;
}

/** One agent of the flow map: a fixed-height node with state, name, role, cost, branch summary and fold knob. */
export function AgentFlowNode({
  row,
  ownCostUsd,
  rollup,
  finished = 0,
  attention,
  now,
  folded = false,
  onToggle,
  style,
}: AgentFlowNodeProps) {
  const { agent, state, task } = row;
  const ui = STATE_UI[state];
  const muted = state === 'stale' || agent.removedAt !== null;
  const name = flowNodeName(agent.name, agent.parentAgentId !== null);
  const isParent = rollup !== undefined || onToggle !== undefined;
  return (
    <div
      data-state={state}
      data-folded={folded ? 'true' : 'false'}
      style={style}
      className={cn(NODE_CLASS, muted && 'text-muted')}
    >
      <div className="flex min-w-0 items-center gap-2">
        <LiveDot state={state} label={agentRowStateTitle(agent, state, now)} emphasis seenAt={agent.lastSeenAt} />
        <span className="min-w-0 truncate font-semibold">{name}</span>
        {agent.role && (
          <Badge tone="neutral" className="shrink-0">
            {agent.role}
          </Badge>
        )}
        <span className="ml-auto shrink-0">
          <Cost usd={ownCostUsd} label={`Cost of ${name}`} />
        </span>
      </div>
      <div className="flex min-w-0 items-center gap-2 overflow-hidden text-xs">
        <span className={`shrink-0 font-semibold ${ui.className}`}>{ui.label}</span>
        {task && showsWorkingPill(agent, task, now) && (
          <WorkingPill size="sm" label={agentPhase(agent, task, now).label} />
        )}
        {finished > 0 && <FinishedChip n={finished} />}
        <AttentionChips attention={attention} />
      </div>
      {rollup && <div className="truncate text-xs text-muted">{branchSummary(rollup)}</div>}
      {isParent && (
        <FoldKnob name={name} folded={folded} count={rollup ? rollup.agents - 1 : undefined} onToggle={onToggle} />
      )}
    </div>
  );
}

export interface ProjectFlowTileProps {
  project: { id: string; name: string };
  agents: number;
  costUsd: number;
  live: number;
  attention: Attention;
  folded?: boolean;
  onToggle?: () => void;
  style?: CSSProperties;
}

/** The root of a project in the flow map. */
export function ProjectFlowTile({
  project,
  agents,
  costUsd,
  live,
  attention,
  folded = false,
  onToggle,
  style,
}: ProjectFlowTileProps) {
  return (
    <div data-folded={folded ? 'true' : 'false'} style={style} className={NODE_CLASS}>
      <Link to={`/projects/${project.id}`} className="min-w-0 truncate font-semibold hover:underline">
        {project.name}
      </Link>
      <div className="truncate text-xs text-muted">
        {agents > 0 ? `${agentsLabel(agents)} · ${formatCost(costUsd)}` : 'no agents'}
      </div>
      <div className="flex min-w-0 items-center gap-2 overflow-hidden text-xs">
        {live > 0 && (
          <span className="inline-flex shrink-0 items-center gap-1 font-semibold text-green-deep">
            <LiveDot state="live" label={`${live} live`} />
            {live} live
          </span>
        )}
        <AttentionChips attention={attention} />
      </div>
      {agents > 0 && <FoldKnob name={project.name} folded={folded} count={agents} onToggle={onToggle} />}
    </div>
  );
}
