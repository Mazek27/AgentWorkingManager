import type { CSSProperties, ReactNode } from 'react';
import { Link } from 'react-router';
import { ACTIVITY_STRIP_HEIGHT, AgentActivityStrip, showsActivityStrip } from '@/components/agents/AgentActivityStrip';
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

/** Height of a node with no chip row (the map's default). */
export const FLOW_NODE_HEIGHT = 88;
const CHIP_LINE = 24;

/**
 * Height of a node that shows `chips` chips in its chip row. The row wraps (two chips per line fit the 240px node next
 * to the fold knob), so the map passes this to `layoutFlow` and nodes never overlap.
 */
export function flowNodeHeight(chips: number, strip = false, pill = false): number {
  return (
    FLOW_NODE_HEIGHT +
    (chips > 0 ? Math.ceil(chips / 2) * CHIP_LINE : 0) +
    (strip ? ACTIVITY_STRIP_HEIGHT + 4 : 0) +
    (pill ? CHIP_LINE : 0)
  );
}

/** True when the node shows the WorkingPill (on a line of its own, so `step 2/5: title` has the room to read). */
export function flowNodeShowsPill(row: Pick<AgentRowData, 'agent' | 'task'>, now: number): boolean {
  return row.task !== null && row.task !== undefined && showsWorkingPill(row.agent, row.task, now);
}

/** Chip row: wraps instead of clipping, and keeps clear of the fold knob on the right edge (`pr-5`). */
const CHIP_ROW = 'flex min-w-0 flex-wrap items-center gap-1 pr-5 text-xs';

const NODE_CLASS = 'relative flex flex-col justify-center gap-1 rounded-board border border-line bg-surface px-3 py-2';

/** Id of the panel an agent's node opens; its control points at it with `aria-controls`. */
export function flowNodePanelId(agentId: string): string {
  return `flow-node-panel-${agentId}`;
}

/**
 * The node's main control: the name, stretched over the whole node (`before:`), so the node is one click target with
 * no nested interactive content. What must stay reachable sits above it with `ABOVE_CONTROL`: tooltips, the panel.
 */
const OPEN_CONTROL =
  'min-w-0 cursor-pointer truncate text-left font-semibold before:absolute before:inset-0 before:rounded-board focus-visible:outline-none focus-visible:before:ring-2 focus-visible:before:ring-accent';
const ABOVE_CONTROL = 'relative z-[1]';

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
      className="absolute -right-3 top-1/2 z-[2] flex size-6 -translate-y-1/2 items-center justify-center rounded-full border border-line bg-surface text-[11px] font-semibold text-fg-body hover:bg-surface-hover"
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
  /** The agent's project has `toolTrace` on: the node may show the activity strip (not when removed or folded). */
  toolTrace?: boolean;
  /** Present on a parent: the fold knob toggles the branch. */
  onToggle?: () => void;
  /** The preview is shown under the header. */
  open?: boolean;
  /** Present on a node that opens: the name becomes the button that toggles it. */
  onOpenChange?: (open: boolean) => void;
  /** Content of the open node; only the open node should get one. */
  preview?: ReactNode;
  style?: CSSProperties;
}

/**
 * One agent of the flow map: a fixed-height node with state, name, role, cost, branch summary and fold knob. It opens
 * in place: the map passes a `preview` and makes room for the taller node.
 */
export function AgentFlowNode({
  row,
  ownCostUsd,
  rollup,
  finished = 0,
  attention,
  now,
  folded = false,
  toolTrace = false,
  onToggle,
  open = false,
  onOpenChange,
  preview,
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
      className={cn(NODE_CLASS, muted && 'text-muted', state === 'waiting' && 'border-purple-border')}
    >
      {state === 'waiting' && (
        <span
          aria-hidden="true"
          data-wait-ring=""
          className="awm-wait-ring pointer-events-none absolute -inset-px rounded-board border-2 border-purple-border"
        />
      )}
      <div className="flex min-w-0 items-center gap-2">
        <span className={cn(ABOVE_CONTROL, 'inline-flex')}>
          <LiveDot state={state} label={agentRowStateTitle(agent, state, now)} emphasis seenAt={agent.lastSeenAt} />
        </span>
        {onOpenChange ? (
          <button
            type="button"
            onClick={() => onOpenChange(!open)}
            aria-label={`Preview ${name}`}
            aria-expanded={open}
            aria-controls={flowNodePanelId(agent.id)}
            className={OPEN_CONTROL}
          >
            {name}
          </button>
        ) : (
          <span className="min-w-0 truncate font-semibold">{name}</span>
        )}
        <span className="ml-auto shrink-0">
          <Cost usd={ownCostUsd} label={`Cost of ${name}`} />
        </span>
      </div>
      <div className="flex min-w-0 items-center gap-2 pr-5 text-xs">
        <span className={`shrink-0 font-semibold ${ui.className}`}>{ui.label}</span>
        {agent.role && (
          <Badge tone="neutral" className="shrink-0">
            {agent.role}
          </Badge>
        )}
      </div>
      {task && showsWorkingPill(agent, task, now) && (
        <div className="flex min-w-0 pr-5">
          <WorkingPill size="sm" label={agentPhase(agent, task, now).label} />
        </div>
      )}
      {rollup && <div className="truncate text-xs text-muted">{branchSummary(rollup)}</div>}
      {(finished > 0 || (attention && attentionChips(attention).length > 0)) && (
        <div data-chips className={CHIP_ROW}>
          {finished > 0 && (
            <span className={ABOVE_CONTROL}>
              <FinishedChip n={finished} />
            </span>
          )}
          <AttentionChips attention={attention} />
        </div>
      )}
      {showsActivityStrip(toolTrace, agent, folded) && <AgentActivityStrip agentId={agent.id} now={now} />}
      {onOpenChange && (
        // Full-bleed under the header; always in the DOM so `aria-controls` names an element, but empty while closed.
        <div
          id={flowNodePanelId(agent.id)}
          hidden={!open}
          className={cn(ABOVE_CONTROL, '-mx-3 -mb-2 mt-1 border-t border-divider')}
        >
          {open ? preview : null}
        </div>
      )}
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
      <div data-chips className={CHIP_ROW}>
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
