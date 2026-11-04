import { type KeyboardEvent, type ReactNode, useCallback, useMemo, useRef, useState } from 'react';
import { useProjects } from '@/api/queries';
import { showsActivityStrip } from '@/components/agents/AgentActivityStrip';
import {
  AgentFlowNode,
  FLOW_NODE_HEIGHT,
  flowNodeHeight,
  flowNodePanelId,
  ProjectFlowTile,
} from '@/components/agents/AgentFlowNode';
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
import {
  type FlowTreeNode,
  flowNodeLayoutHeight,
  flowTreeFromAgents,
  layoutFlow,
  type MeasuredNode,
  nextMeasuredNode,
} from '@/lib/agents/flowLayout';
import { cn } from '@/lib/utils';
import { AgentFlowNodePreview } from './AgentFlowNodePreview';
import { observeHeight } from './observeHeight';

type RowAgent = AgentRowData['agent'];

const NODE_WIDTH = 240;
const PROJECT_PREFIX = 'project:';
/** The motion.css curve; positions and link shapes ease with it unless the user prefers reduced motion. */
const MOVE =
  'motion-safe:transition-[left,top] motion-safe:duration-[380ms] motion-safe:ease-[cubic-bezier(0.22,1,0.36,1)]';
const LINK = 'motion-safe:[transition:d_380ms_cubic-bezier(0.22,1,0.36,1)]';
const FILL = { height: '100%' };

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
 *
 * One agent node at a time opens in place (`?open=<agentId>`, replace navigation; its button or Escape closes it): it
 * shows its preview, and the map measures the node and lays it out at that height, so the others move out of the way.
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
  /** Every project gets a tile, also one without agents. `toolTrace` absent = off, as on the project itself. */
  projects: readonly { id: string; name: string; toolTrace?: boolean }[];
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
  const projectList = useProjects();
  const traced = new Set((projectList.data ?? []).filter((p) => p.toolTrace === true).map((p) => p.id));
  const onToggle = (id: string) => setFoldedParam(serializeFolded(toggleFolded(folded, id)));

  const [openParam, setOpen] = useSearchParamState('open', (raw) => raw ?? '', { default: '' });
  const openId = openParam === '' ? null : openParam;
  const [measured, setMeasured] = useState<MeasuredNode | null>(null);
  const measureOpen = useCallback(
    (el: HTMLElement | null) => {
      if (el === null || openId === null) return;
      return observeHeight(el, (height) => setMeasured((prev) => nextMeasuredNode(prev, openId, height)));
    },
    [openId],
  );
  const frame = useRef<HTMLDivElement>(null);
  /** A closing or switching panel takes the focus inside it along: hand it to the control of the node instead. */
  const focusControl = (id: string) =>
    frame.current?.querySelector<HTMLElement>(`[aria-controls="${CSS.escape(flowNodePanelId(id))}"]`)?.focus();
  const onKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    // React events bubble out of portals too: Escape in a dialog opened from the preview is that dialog's.
    if (e.key !== 'Escape' || openId === null || !e.currentTarget.contains(e.target as Node)) return;
    focusControl(openId);
    setOpen('');
  };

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
  const traceOn = (projectId: string) => {
    const project = projects.find((p) => p.id === projectId);
    // An unlisted project: nothing says the trace is off, so no hint to turn it on.
    return project === undefined || project.toolTrace === true;
  };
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
    heightOf: (id) => flowNodeLayoutHeight(id, heights.get(id) ?? FLOW_NODE_HEIGHT, openId, measured),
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
        style={FILL}
      />,
    );
    for (const n of flatten(b.roots)) {
      const hasChildren = n.children.length > 0;
      const isOpen = n.agent.id === openId;
      const isFolded = hasChildren && folded.has(n.agent.id);
      // The layout sets the height of the positioned box around this; the open node keeps its natural height here, so
      // what is measured is its content and never the height the layout gave it. Same tree open or closed: the button
      // inside must not remount, it holds the focus.
      content.set(
        n.agent.id,
        <div ref={isOpen ? measureOpen : undefined} style={isOpen ? undefined : FILL}>
          <AgentFlowNode
            row={rowOf(n.agent.id)}
            ownCostUsd={n.ownCostUsd}
            rollup={hasChildren ? n.rollup : undefined}
            finished={n.finished}
            attention={hasChildren ? branchAttention(n, stateOf) : undefined}
            now={now}
            folded={isFolded}
            toolTrace={traced.has(b.id)}
            onToggle={hasChildren ? () => onToggle(n.agent.id) : undefined}
            open={isOpen}
            onOpenChange={(next) => setOpen(next ? n.agent.id : '')}
            preview={
              isOpen ? (
                <AgentFlowNodePreview
                  node={n}
                  row={rowOf(n.agent.id)}
                  now={now}
                  traceOn={traceOn(n.agent.projectId)}
                  stateOf={stateOf}
                  onOpenChild={
                    // A folded branch has no child nodes to open.
                    isFolded
                      ? undefined
                      : (id) => {
                          focusControl(id);
                          setOpen(id);
                        }
                  }
                />
              ) : undefined
            }
            style={FILL}
          />
        </div>,
      );
    }
  }

  const w = layout.width + 32;
  const h = layout.height + 32;
  return (
    <div
      ref={frame}
      role="region"
      aria-label="Agent flow map"
      onKeyDown={onKeyDown}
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
              // On top of the nodes still moving out of its way.
              className={cn('absolute', MOVE, n.id === openId && 'z-10')}
              style={{ left: n.x + 16, top: n.y + 16, width: n.width, height: n.height }}
            >
              {content.get(n.id)}
            </div>
          ))}
      </div>
    </div>
  );
}
