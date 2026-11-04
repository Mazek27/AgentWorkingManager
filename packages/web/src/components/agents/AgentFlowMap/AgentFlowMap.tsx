import { useQueries } from '@tanstack/react-query';
import { type ReactNode, useMemo } from 'react';
import { agentToolCallsQuery, useProjects } from '@/api/queries';
import { showsActivityStrip } from '@/components/agents/AgentActivityStrip';
import { AgentFlowNode, FLOW_NODE_HEIGHT, flowNodeHeight, ProjectFlowTile } from '@/components/agents/AgentFlowNode';
import {
  AgentFlowSignals,
  buildSignal,
  SIGNAL_HOP_MS,
  SIGNAL_RING_MS,
  useFlowSignals,
} from '@/components/agents/AgentFlowSignals';
import type { AgentRowData } from '@/components/agents/AgentRow';
import { useSearchParamState } from '@/hooks/useSearchParamState';
import {
  type AgentTreeNode,
  attentionChips,
  branchAttention,
  buildAgentTree,
  forestAttention,
  parseFolded,
  pruneAgentTree,
  serializeFolded,
  toggleFolded,
} from '@/lib/agents/agentTree';
import { type FlowTreeNode, flowTreeFromAgents, layoutFlow } from '@/lib/agents/flowLayout';
import { cn } from '@/lib/utils';

type RowAgent = AgentRowData['agent'];

const NODE_WIDTH = 240;
const PROJECT_PREFIX = 'project:';
/** The motion.css curve; positions and link shapes ease with it unless the user prefers reduced motion. */
const MOVE =
  'motion-safe:transition-[left,top] motion-safe:duration-[380ms] motion-safe:ease-[cubic-bezier(0.22,1,0.36,1)]';
const LINK = 'motion-safe:[transition:d_380ms_cubic-bezier(0.22,1,0.36,1)]';

interface ProjectBranch {
  id: string;
  name: string;
  roots: AgentTreeNode<RowAgent>[];
}

function flatten(roots: readonly AgentTreeNode<RowAgent>[]): AgentTreeNode<RowAgent>[] {
  return roots.flatMap((r) => [r, ...flatten(r.children)]);
}

/**
 * The agent flow map (`/agents?view=tree`): one tile per project, its agents as a tree of nodes to the right
 * (columns by depth), joined by curves. Nodes and tiles fold (`?folded=a,b`, project tiles as `project:<id>`, replace
 * navigation, so a reload keeps the view); a folded node still shows the waiting / stale count of its branch.
 */
export function AgentFlowMap({
  rows,
  projects,
  costOf,
  now,
  isShown,
  questionsKnown = false,
}: {
  /** Every agent, the removed ones included: the branches are built from all of them. */
  rows: readonly AgentRowData[];
  /** Every project gets a tile, also one without agents. */
  projects: readonly { id: string; name: string }[];
  /** Which agents get a node (state filter, `Show removed`); the others stay in the branch totals. */
  isShown?: (agent: RowAgent) => boolean;
  /** Measured cost of one agent in USD. */
  costOf: (agentId: string) => number | null | undefined;
  now: number;
  /** True once the open questions have loaded; until then a missing question is not "no question" for the changes. */
  questionsKnown?: boolean;
}) {
  const [foldedParam, setFoldedParam] = useSearchParamState('folded', (raw) => serializeFolded(parseFolded(raw)), {
    default: '',
  });
  const folded = useMemo(() => parseFolded(foldedParam), [foldedParam]);
  const projectList = useProjects();
  const traced = new Set((projectList.data ?? []).filter((p) => p.toolTrace === true).map((p) => p.id));
  const onToggle = (id: string) => setFoldedParam(serializeFolded(toggleFolded(folded, id)));

  // Every row, not the shown ones: a filter is not a change. `flashes` (fail / stale / unstale) are for the nodes.
  // Failed calls come from the same queries as the activity strip (same keys, no extra fetch): only nodes that show it.
  const parentIds = new Set(rows.map((r) => r.agent.parentAgentId));
  const hasFoldedChildren = (id: string) => folded.has(id) && parentIds.has(id);
  const tracedIds = rows
    .filter((r) => showsActivityStrip(traced.has(r.agent.projectId), r.agent, hasFoldedChildren(r.agent.id)))
    .map((r) => r.agent.id);
  const callResults = useQueries({
    queries: tracedIds.map((id) => agentToolCallsQuery(id, true)),
    combine: (res) => new Map(tracedIds.map((id, i) => [id, res[i]?.data] as const)),
  });
  const callsOf = (id: string) => {
    const r = callResults.get(id);
    return r?.enabled ? r.calls : undefined;
  };
  const { playing, flashes } = useFlowSignals(rows, {
    now,
    questionsKnown,
    callsOf,
    lifeMs: (c) => (c.path.length + 1) * SIGNAL_HOP_MS + SIGNAL_RING_MS,
  });

  const spawning = new Set(playing.filter((c) => c.kind === 'spawn').map((c) => c.agentId));
  const failing = new Set(flashes.filter((c) => c.kind === 'fail').map((c) => c.agentId));
  const staleLinkTo = new Set(rows.filter((r) => r.state === 'stale').map((r) => r.agent.id));

  const rowById = new Map(rows.map((r) => [r.agent.id, r]));
  const rowOf = (id: string) => rowById.get(id)!;
  const stateOf = (a: RowAgent) => rowOf(a.id).state;

  const byProject = new Map<string, AgentRowData[]>();
  for (const r of rows) byProject.set(r.agent.projectId, [...(byProject.get(r.agent.projectId) ?? []), r]);
  const known = new Set(projects.map((p) => p.id));
  const all = [
    ...projects,
    ...[...byProject.keys()]
      .filter((id) => !known.has(id))
      .map((id) => ({ id, name: byProject.get(id)?.[0]?.projectName || id })),
  ];
  const branches: ProjectBranch[] = all.map((p) => {
    const agents = (byProject.get(p.id) ?? []).map((r) => r.agent);
    const built = buildAgentTree(agents, { costOf, now });
    return { id: p.id, name: p.name, roots: isShown ? pruneAgentTree(built, isShown) : built };
  });

  if (branches.length === 0) return <p className="text-sm text-muted">No agents right now.</p>;

  const forest: FlowTreeNode[] = branches.map((b) => ({
    id: `${PROJECT_PREFIX}${b.id}`,
    children: flowTreeFromAgents(b.roots),
  }));
  // A node's chip row (live count, finished, waiting / stale) wraps, so its height follows the chips it shows.
  const heights = new Map<string, number>();
  for (const b of branches) {
    const live = b.roots.reduce((sum, r) => sum + r.rollup.live, 0);
    heights.set(
      `${PROJECT_PREFIX}${b.id}`,
      flowNodeHeight((live > 0 ? 1 : 0) + attentionChips(forestAttention(b.roots, stateOf)).length),
    );
    for (const n of flatten(b.roots)) {
      const chips = n.children.length > 0 ? attentionChips(branchAttention(n, stateOf)).length : 0;
      const strip = showsActivityStrip(traced.has(b.id), n.agent, n.children.length > 0 && folded.has(n.agent.id));
      heights.set(n.agent.id, flowNodeHeight(chips + (n.finished > 0 ? 1 : 0), strip));
    }
  }
  const layout = layoutFlow(forest, {
    folded,
    nodeWidth: NODE_WIDTH,
    heightOf: (id) => heights.get(id) ?? FLOW_NODE_HEIGHT,
    defaultHeight: FLOW_NODE_HEIGHT,
  });

  const content = new Map<string, ReactNode>();
  for (const b of branches) {
    const pid = `${PROJECT_PREFIX}${b.id}`;
    content.set(
      pid,
      <ProjectFlowTile
        project={{ id: b.id, name: b.name }}
        agents={b.roots.reduce((s, r) => s + r.rollup.agents, 0)}
        costUsd={b.roots.reduce((s, r) => s + r.rollup.costUsd, 0)}
        live={b.roots.reduce((s, r) => s + r.rollup.live, 0)}
        attention={forestAttention(b.roots, stateOf)}
        folded={folded.has(pid)}
        onToggle={() => onToggle(pid)}
        style={{ height: '100%' }}
      />,
    );
    for (const n of flatten(b.roots)) {
      const hasChildren = n.children.length > 0;
      content.set(
        n.agent.id,
        <AgentFlowNode
          row={rowOf(n.agent.id)}
          ownCostUsd={n.ownCostUsd}
          rollup={hasChildren ? n.rollup : undefined}
          finished={n.finished}
          attention={hasChildren ? branchAttention(n, stateOf) : undefined}
          now={now}
          folded={hasChildren && folded.has(n.agent.id)}
          toolTrace={traced.has(b.id)}
          onToggle={hasChildren ? () => onToggle(n.agent.id) : undefined}
          style={{ height: '100%' }}
        />,
      );
    }
  }

  const signals = playing.flatMap((c) => buildSignal(c, layout) ?? []);
  const w = layout.width + 32;
  const h = layout.height + 32;
  return (
    <div
      role="region"
      aria-label="Agent flow map"
      className="max-h-[70vh] min-w-0 overflow-auto rounded border border-line"
    >
      <div className="relative" style={{ width: w, height: h }}>
        <svg aria-hidden="true" className="pointer-events-none absolute inset-0 text-line" width={w} height={h}>
          <g transform="translate(16 16)">
            {layout.links.map((l) => (
              <path
                key={l.id}
                d={l.path}
                fill="none"
                stroke="currentColor"
                strokeWidth={1.5}
                strokeDasharray={staleLinkTo.has(l.childId) ? '5 4' : undefined}
                className={LINK}
              />
            ))}
          </g>
        </svg>
        <AgentFlowSignals signals={signals} />
        {layout.nodes
          .filter((n) => n.visible)
          .map((n) => (
            <div
              key={n.id}
              data-stale={staleLinkTo.has(n.id) ? 'true' : undefined}
              className={cn(
                'absolute motion-safe:transition-opacity',
                MOVE,
                staleLinkTo.has(n.id) && 'opacity-60',
                spawning.has(n.id) && 'awm-node-in',
                failing.has(n.id) && 'awm-node-fail',
              )}
              style={{ left: n.x + 16, top: n.y + 16, width: n.width, height: n.height }}
            >
              {content.get(n.id)}
            </div>
          ))}
      </div>
    </div>
  );
}
