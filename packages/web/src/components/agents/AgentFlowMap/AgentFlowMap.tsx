import { useQueries } from '@tanstack/react-query';
import {
  type KeyboardEvent,
  type ReactNode,
  type UIEvent,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import { agentToolCallsQuery, useProjects } from '@/api/queries';
import { showsActivityStrip } from '@/components/agents/AgentActivityStrip';
import {
  AgentFlowNode,
  FLOW_NODE_HEIGHT,
  flowNodeHeight,
  flowNodePanelId,
  flowNodeShowsPill,
  ProjectFlowTile,
} from '@/components/agents/AgentFlowNode';
import {
  AgentFlowSignals,
  buildSignal,
  SIGNAL_HOP_MS,
  SIGNAL_RING_MS,
  useFlowSignals,
} from '@/components/agents/AgentFlowSignals';
import type { AgentRowData } from '@/components/agents/AgentRow';
import { useReducedMotion } from '@/hooks/useReducedMotion';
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
  inScrollWindow,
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
/** Nodes are mounted only near the visible part of the frame: a board with every removed agent has thousands. */
const WINDOW_STEP = 400;
const WINDOW_OVERSCAN = 600;
const FIRST_WINDOW_HEIGHT = 1000;
const MAP_PAD = 16;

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
  questionsKnown = false,
}: {
  /** Every agent, the removed ones included: the branches are built from all of them. */
  rows: readonly AgentRowData[];
  /** Names and trace settings; only a project with a shown agent gets a tile. `toolTrace` absent = off, as on the project itself. */
  projects: readonly { id: string; name: string; toolTrace?: boolean }[];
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
  const reducedMotion = useReducedMotion();
  const frame = useRef<HTMLDivElement>(null);
  // Scroll position in steps, so a scroll re-renders only when it crosses one; the height is that of the frame.
  const [scrollTop, setScrollTop] = useState(0);
  const [frameHeight, setFrameHeight] = useState(FIRST_WINDOW_HEIGHT);
  const onScroll = (e: UIEvent<HTMLDivElement>) =>
    setScrollTop(Math.floor(e.currentTarget.scrollTop / WINDOW_STEP) * WINDOW_STEP);
  // A ref callback: the frame goes away while no project has a shown agent and comes back as a new element.
  const attachFrame = useCallback((el: HTMLDivElement | null) => {
    frame.current = el;
    if (el === null) return;
    const stop = observeHeight(el, setFrameHeight);
    return () => {
      stop();
      frame.current = null;
      setScrollTop(0);
    };
  }, []);
  // Opening or closing a node re-centres its parents and moves the node itself (by up to hundreds of px for an
  // orchestrator with many children): for a moment the frame keeps the node's control where it was on screen.
  const anchor = useRef<{ id: string; offset: number; until: number } | null>(null);
  const anchorY = useRef<{ id: string; y: number } | null>(null);
  const toggleRef = useRef<((id: string, next: string) => void) | null>(null);
  // The first view lands on the open node (`?open=`), else on the first project: a tile is centred on its branch, which
  // can be far down.
  const firstTileY = useRef<number | null>(null);
  const landed = useRef(false);
  useEffect(() => {
    const el = frame.current;
    if (landed.current || !el || firstTileY.current === null) return;
    landed.current = true;
    el.scrollTop = Math.max(0, firstTileY.current - MAP_PAD);
  });
  useEffect(() => {
    const a = anchor.current;
    const el = frame.current;
    if (!a || !el || Date.now() > a.until || anchorY.current?.id !== a.id) return;
    const top = Math.max(0, anchorY.current.y + MAP_PAD - a.offset);
    if (Math.abs(top - el.scrollTop) < 1) return;
    el.scrollTo({ top, behavior: reducedMotion ? 'auto' : 'smooth' });
  });
  /** A closing or switching panel takes the focus inside it along: hand it to the control of the node instead. */
  const focusControl = (id: string) =>
    frame.current?.querySelector<HTMLElement>(`[aria-controls="${CSS.escape(flowNodePanelId(id))}"]`)?.focus();
  const onKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    // React events bubble out of portals too: Escape in a dialog opened from the preview is that dialog's.
    if (e.key !== 'Escape' || openId === null || !e.currentTarget.contains(e.target as Node)) return;
    focusControl(openId);
    if (toggleRef.current) toggleRef.current(openId, '');
    else setOpen('');
  };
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
  const branches: ProjectBranch[] = all
    .map((p) => {
      const agents = (byProject.get(p.id) ?? []).map((r) => r.agent);
      const built = buildAgentTree(agents, { costOf, now });
      return { id: p.id, name: p.name, roots: isShown ? pruneAgentTree(built, isShown) : built };
    })
    .filter((b) => b.roots.length > 0);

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
      heights.set(
        n.agent.id,
        flowNodeHeight(chips + (n.finished > 0 ? 1 : 0), strip, flowNodeShowsPill(rowOf(n.agent.id), now)),
      );
    }
  }
  const layout = layoutFlow(forest, {
    folded,
    nodeWidth: NODE_WIDTH,
    heightOf: (id) => flowNodeLayoutHeight(id, heights.get(id) ?? FLOW_NODE_HEIGHT, openId, measured),
    defaultHeight: FLOW_NODE_HEIGHT,
  });

  const yOf = (id: string) => layout.nodes.find((n) => n.id === id)?.y;
  const openY = openId === null ? undefined : yOf(openId);
  firstTileY.current = openY ?? yOf(`${PROJECT_PREFIX}${branches[0]!.id}`) ?? null;
  const anchorId = anchor.current?.id;
  anchorY.current = anchorId === undefined ? null : { id: anchorId, y: yOf(anchorId) ?? 0 };
  /** Open (or close, `next` = '') `id`, keeping its control where it is on screen. */
  const toggleOpen = (id: string, next: string) => {
    const y = yOf(id);
    const el = frame.current;
    if (y !== undefined && el) anchor.current = { id, offset: y + MAP_PAD - el.scrollTop, until: Date.now() + 900 };
    setOpen(next);
  };
  toggleRef.current = toggleOpen;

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
            onOpenChange={(next) => toggleOpen(n.agent.id, next ? n.agent.id : '')}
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
                          toggleOpen(id, id);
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

  const signals = playing.flatMap((c) => buildSignal(c, layout) ?? []);
  const w = layout.width + 32;
  const h = layout.height + 32;
  return (
    <div
      ref={attachFrame}
      role="region"
      aria-label="Agent flow map"
      onKeyDown={onKeyDown}
      onScroll={onScroll}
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
          .filter(
            (n) =>
              n.visible &&
              (n.id === openId ||
                inScrollWindow(n, {
                  top: scrollTop - MAP_PAD - WINDOW_OVERSCAN,
                  bottom: scrollTop + frameHeight + WINDOW_STEP + WINDOW_OVERSCAN,
                })),
          )
          .map((n) => (
            <div
              key={n.id}
              data-stale={staleLinkTo.has(n.id) ? 'true' : undefined}
              // On top of the nodes still moving out of its way.
              className={cn(
                'absolute motion-safe:transition-opacity',
                MOVE,
                n.id === openId && 'z-10',
                staleLinkTo.has(n.id) && 'opacity-[0.72]',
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
