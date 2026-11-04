import { type ReactNode, useMemo } from 'react';
import { AgentFlowNode, ProjectFlowTile } from '@/components/agents/AgentFlowNode';
import type { AgentRowData } from '@/components/agents/AgentRow';
import { useSearchParamState } from '@/hooks/useSearchParamState';
import {
  type AgentTreeNode,
  branchAttention,
  buildAgentTree,
  forestAttention,
  parseFolded,
  pruneAgentTree,
  serializeFolded,
  toggleFolded,
} from '@/lib/agents/agentTree';
import { type FlowTreeNode, flowTreeFromAgents, layoutFlow } from '@/lib/agents/flowLayout';

type RowAgent = AgentRowData['agent'];

const NODE_WIDTH = 240;
const NODE_HEIGHT = 88;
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
}) {
  const [foldedParam, setFoldedParam] = useSearchParamState('folded', (raw) => serializeFolded(parseFolded(raw)), {
    default: '',
  });
  const folded = useMemo(() => parseFolded(foldedParam), [foldedParam]);
  const onToggle = (id: string) => setFoldedParam(serializeFolded(toggleFolded(folded, id)));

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
  const layout = layoutFlow(forest, {
    folded,
    nodeWidth: NODE_WIDTH,
    heightOf: () => NODE_HEIGHT,
    defaultHeight: NODE_HEIGHT,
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
          onToggle={hasChildren ? () => onToggle(n.agent.id) : undefined}
          style={{ height: '100%' }}
        />,
      );
    }
  }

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
              <path key={l.id} d={l.path} fill="none" stroke="currentColor" strokeWidth={1.5} className={LINK} />
            ))}
          </g>
        </svg>
        {layout.nodes
          .filter((n) => n.visible)
          .map((n) => (
            <div
              key={n.id}
              className={`absolute ${MOVE}`}
              style={{ left: n.x + 16, top: n.y + 16, width: n.width, height: n.height }}
            >
              {content.get(n.id)}
            </div>
          ))}
      </div>
    </div>
  );
}
