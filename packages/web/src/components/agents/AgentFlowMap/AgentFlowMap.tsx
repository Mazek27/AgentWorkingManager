import { useQueries } from '@tanstack/react-query';
import { type KeyboardEvent, useEffect, useMemo, useRef, useState } from 'react';
import { Link, useNavigate } from 'react-router';
import { agentToolCallsQuery, useProjects } from '@/api/queries';
import {
  AgentFlowSignals,
  buildSignal,
  SIGNAL_HOP_MS,
  SIGNAL_RING_MS,
  useFlowSignals,
} from '@/components/agents/AgentFlowSignals';
import type { AgentRowData } from '@/components/agents/AgentRow';
import { STATE_UI } from '@/components/agents/AgentTreeCard';
import { useReducedMotion } from '@/hooks/useReducedMotion';
import { useSearchParamState } from '@/hooks/useSearchParamState';
import { agentPhase, showsWorkingPill } from '@/lib/agents/agentPhase';
import {
  type AgentTreeNode,
  agentsLabel,
  attentionChips,
  branchAttention,
  buildAgentTree,
  flowNodeName,
  forestAttention,
  formatCost,
  parseFolded,
  pruneAgentTree,
  serializeFolded,
  toggleFolded,
} from '@/lib/agents/agentTree';
import { type FlowBubbleSource, newBubbleTracker, stepBubbles } from '@/lib/agents/flowBubbles';
import type { FlowHit } from '@/lib/agents/flowCanvas';
import { EMPTY_GHOST_TRACKER, FLOW_GHOST_MS, stepGhosts } from '@/lib/agents/flowGhosts';
import { isolationSet } from '@/lib/agents/flowIsolation';
import { type FlowTreeNode, flowTreeFromAgents, layoutFlow } from '@/lib/agents/flowLayout';
import { formatDuration } from '@/lib/format/duration';
import { AgentFlowNodePreview } from './AgentFlowNodePreview';
import type { FlowScene, FlowSceneNode } from './drawFlow';
import { FlowCanvas } from './FlowCanvas';
import { IsolationBanner } from './IsolationBanner';

type RowAgent = AgentRowData['agent'];

const NODE_WIDTH = 288;
const NODE_HEIGHT = 112;
const TILE_HEIGHT = 88;
const COLUMN_GAP = 72;
/** Room above each node for its tool bubbles. */
const ROW_GAP = 56;
const PROJECT_PREFIX = 'project:';
const PANEL_ID = 'flow-node-panel';

interface ProjectBranch {
  id: string;
  name: string;
  roots: AgentTreeNode<RowAgent>[];
}

function flatten(roots: readonly AgentTreeNode<RowAgent>[]): AgentTreeNode<RowAgent>[] {
  return roots.flatMap((r) => [r, ...flatten(r.children)]);
}

/** What an agent's node says it is doing until it writes a description of its own: its current step or task. */
function fallbackText(row: AgentRowData, now: number): string | null {
  if (!row.task) return null;
  return showsWorkingPill(row.agent, row.task, now) ? agentPhase(row.agent, row.task, now).label : row.task.title;
}

/** `up 42m · seen 3s`: how long the agent has run and when it last called in. */
function metaLine(agent: RowAgent, now: number): string {
  const seenMs = Math.max(0, now - Date.parse(agent.lastSeenAt));
  const seen = seenMs < 60_000 ? `${Math.floor(seenMs / 1000)}s` : formatDuration(seenMs);
  return `up ${formatDuration(now - Date.parse(agent.registeredAt))} · seen ${seen}`;
}

/**
 * The agent flow map (`/agents?view=tree`) drawn on a canvas: one tile per project, its agents as a tree of nodes to
 * the right (columns by depth), joined by curves. The map zooms and pans (`FlowCanvas`) with three levels of detail; a
 * zoom never moves a node. Nodes and tiles fold (`?folded=a,b`, project tiles as `project:<id>`, replace navigation, so
 * a reload keeps the view); a folded node still shows the waiting / stale count of its branch.
 *
 * A canvas holds no controls, so one agent at a time opens in a preview docked over the map (`?open=<agentId>`, replace
 * navigation; its close button or Escape closes it), and a visually hidden list after the canvas gives keyboards and
 * screen readers every agent, its state and its fold control. Focus in that list moves a ring on the canvas.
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
  const navigate = useNavigate();
  const [foldedParam, setFoldedParam] = useSearchParamState('folded', (raw) => serializeFolded(parseFolded(raw)), {
    default: '',
  });
  const folded = useMemo(() => parseFolded(foldedParam), [foldedParam]);
  const projectList = useProjects();
  const traced = new Set((projectList.data ?? []).filter((p) => p.toolTrace === true).map((p) => p.id));
  const onToggle = (id: string) => setFoldedParam(serializeFolded(toggleFolded(folded, id)));

  const [openParam, setOpen] = useSearchParamState('open', (raw) => raw ?? '', { default: '' });
  const [focusId, setFocusId] = useState<string | null>(null);
  /** The node whose branch stays lit; the rest of the map is dimmed. Set when a node opens. */
  const [isolatedId, setIsolatedId] = useState<string | null>(null);
  const openAndIsolate = (id: string) => {
    setOpen(id);
    setIsolatedId(id === '' ? null : id);
  };
  const list = useRef<HTMLUListElement>(null);

  // Every row, not the shown ones: a filter is not a change. `flashes` (fail / stale / unstale) are for the nodes.
  // Failed calls and the bubbles come from one query per traced agent.
  const tracedIds = rows
    .filter((r) => traced.has(r.agent.projectId) && r.agent.removedAt === null)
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
  const failing = new Set(flashes.filter((c) => c.kind === 'fail').map((c) => c.agentId));

  const bubbleSources = new Map<string, FlowBubbleSource>();
  for (const [id, r] of callResults) if (r?.enabled) bubbleSources.set(id, r);
  // Same input, same result: repeating this in a second render pass changes nothing.
  const bubbleTracker = useRef(newBubbleTracker());
  bubbleTracker.current = stepBubbles(bubbleTracker.current, bubbleSources, Date.now());

  const reduced = useReducedMotion();
  const ghostTracker = useRef(EMPTY_GHOST_TRACKER);
  const lastRows = useRef(new Map<string, AgentRowData>());
  const [, setGhostExpired] = useState(0);

  const rowById = new Map(rows.map((r) => [r.agent.id, r]));
  const rowOf = (id: string) => rowById.get(id)!;
  const stateOf = (a: RowAgent) => rowOf(a.id).state;

  const treesOf = (list: readonly AgentRowData[]): ProjectBranch[] => {
    const byProject = new Map<string, AgentRowData[]>();
    for (const r of list) byProject.set(r.agent.projectId, [...(byProject.get(r.agent.projectId) ?? []), r]);
    const known = new Set(projects.map((p) => p.id));
    const all = [
      ...projects,
      ...[...byProject.keys()]
        .filter((id) => !known.has(id))
        .map((id) => ({ id, name: byProject.get(id)?.[0]?.projectName || id })),
    ];
    return all.map((p) => {
      const agents = (byProject.get(p.id) ?? []).map((r) => r.agent);
      return { id: p.id, name: p.name, roots: buildAgentTree(agents, { costOf, now }) };
    });
  };
  const prune = (trees: ProjectBranch[], show: ((agent: RowAgent) => boolean) | undefined): ProjectBranch[] =>
    trees.map((b) => (show ? { ...b, roots: pruneAgentTree(b.roots, show) } : b)).filter((b) => b.roots.length > 0);
  // A finished agent that just left stays as a ghost while it fades; under reduced motion it leaves at once.
  const current = prune(treesOf(rows), isShown);
  ghostTracker.current = stepGhosts(
    ghostTracker.current,
    new Set(current.flatMap((b) => flatten(b.roots).map((n) => n.agent.id))),
    // Finished, or no longer sent at all: the server drops a tree once every agent in it is removed.
    (id) => rowById.get(id)?.agent.removedAt !== null,
    Date.now(),
  );
  const ghosts = reduced ? new Map<string, number>() : ghostTracker.current.ghosts;
  // The last row of an agent that is no longer sent, for as long as its ghost needs it.
  const gone = [...ghosts.keys()].filter((id) => !rowById.has(id)).map((id) => lastRows.current.get(id)!);
  lastRows.current = new Map([...gone, ...rows].map((r) => [r.agent.id, r]));
  for (const r of gone) rowById.set(r.agent.id, r);
  const branches =
    ghosts.size === 0 ? current : prune(treesOf([...rows, ...gone]), (a) => ghosts.has(a.id) || (isShown?.(a) ?? true));
  const stayingProjects = new Set(current.map((b) => b.id));
  const nextExpiry = ghosts.size === 0 ? null : Math.min(...ghosts.values()) + FLOW_GHOST_MS;
  useEffect(() => {
    if (nextExpiry === null) return;
    const timer = setTimeout(() => setGhostExpired((n) => n + 1), Math.max(0, nextExpiry - Date.now()));
    return () => clearTimeout(timer);
  }, [nextExpiry]);

  if (branches.length === 0) return <p className="text-sm text-muted">No agents right now.</p>;

  const forest: FlowTreeNode[] = branches.map((b) => ({
    id: `${PROJECT_PREFIX}${b.id}`,
    children: flowTreeFromAgents(b.roots),
  }));
  const layout = layoutFlow(forest, {
    folded,
    nodeWidth: NODE_WIDTH,
    columnGap: COLUMN_GAP,
    rowGap: ROW_GAP,
    heightOf: (id) => (id.startsWith(PROJECT_PREFIX) ? TILE_HEIGHT : NODE_HEIGHT),
    defaultHeight: NODE_HEIGHT,
  });
  const visibleIds = new Set(layout.nodes.filter((n) => n.visible).map((n) => n.id));
  const traceOn = (projectId: string) => {
    const project = projects.find((p) => p.id === projectId);
    // An unlisted project: nothing says the trace is off, so no hint to turn it on.
    return project === undefined || project.toolTrace === true;
  };

  const isolated =
    isolatedId === null
      ? null
      : isolationSet(
          layout.nodes.filter((n) => n.visible),
          isolatedId,
        );
  const isolatedNode = isolated?.size ? isolatedId : null;
  const lit = (id: string) => isolated === null || isolated.size === 0 || isolated.has(id);

  const place = (id: string) => {
    const at = layout.byId.get(id)!;
    return { x: at.x, y: at.y, width: at.width, height: at.height, parentId: at.parentId };
  };
  const nodes: FlowSceneNode[] = [];
  const nodeById = new Map<string, AgentTreeNode<RowAgent>>();
  for (const b of branches) {
    const pid = `${PROJECT_PREFIX}${b.id}`;
    const live = b.roots.reduce((s, r) => s + r.rollup.live, 0);
    if (visibleIds.has(pid)) {
      nodes.push({
        id: pid,
        kind: 'project',
        ...place(pid),
        name: b.name,
        text: `${agentsLabel(b.roots.reduce((s, r) => s + r.rollup.agents, 0))} · ${formatCost(b.roots.reduce((s, r) => s + r.rollup.costUsd, 0))}`,
        liveLabel: live > 0 ? `${live} live` : undefined,
        chips: attentionChips(forestAttention(b.roots, stateOf)),
        foldable: true,
        folded: folded.has(pid),
        foldedCount: b.roots.length,
        dimmed: !lit(pid),
        failing: false,
        leaving: !stayingProjects.has(b.id),
      });
    }
    for (const n of flatten(b.roots)) {
      nodeById.set(n.agent.id, n);
      if (!visibleIds.has(n.agent.id)) continue;
      const row = rowOf(n.agent.id);
      const hasChildren = n.children.length > 0;
      nodes.push({
        id: n.agent.id,
        kind: 'agent',
        ...place(n.agent.id),
        name: flowNodeName(n.agent.name, n.agent.parentAgentId !== null),
        state: row.state,
        stateLabel: STATE_UI[row.state].label,
        role: n.agent.role,
        cost: formatCost(n.ownCostUsd),
        text: n.agent.description ?? fallbackText(row, now),
        meta: metaLine(n.agent, now),
        textIsFallback: n.agent.description === null || n.agent.description === undefined,
        chips: [
          ...(hasChildren ? attentionChips(branchAttention(n, stateOf)) : []),
          ...(n.finished > 0 ? [{ kind: 'finished' as const, label: `${n.finished} finished` }] : []),
        ],
        foldable: hasChildren,
        folded: hasChildren && folded.has(n.agent.id),
        foldedCount: hasChildren ? n.rollup.agents - 1 : undefined,
        dimmed: row.state === 'stale' || n.agent.removedAt !== null || !lit(n.agent.id),
        failing: failing.has(n.agent.id),
        leaving: ghosts.has(n.agent.id),
      });
    }
  }
  const scene: FlowScene = {
    nodes,
    links: layout.links.map((l) => ({
      id: l.id,
      parentId: l.parentId,
      childId: l.childId,
      dashed: rowById.get(l.childId)?.state === 'stale',
    })),
    bubbles: bubbleTracker.current.byAgent,
  };

  // Only an agent on the map opens: not an unknown id, a project tile or a node hidden in a folded branch.
  const openId =
    openParam !== '' && nodes.some((n) => n.id === openParam && n.kind === 'agent' && !n.leaving) ? openParam : null;
  const openNode = openId === null ? undefined : nodeById.get(openId);

  /** A closing panel takes the focus inside it along: hand it to the agent's control in the list. */
  const focusControl = (id: string) =>
    list.current?.querySelector<HTMLElement>(`[data-open-control="${CSS.escape(id)}"]`)?.focus();

  const close = (id: string) => {
    focusControl(id);
    openAndIsolate('');
  };
  const clearIsolation = () => setIsolatedId(null);
  const onKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    // React events bubble out of portals too: Escape in a dialog opened from the preview is that dialog's.
    if (e.key !== 'Escape' || !e.currentTarget.contains(e.target as Node)) return;
    if (openId !== null) close(openId);
    else clearIsolation();
  };
  const onHit = (hit: FlowHit) => {
    if (hit.kind === 'fold') onToggle(hit.id);
    else if (hit.kind === 'agent') openAndIsolate(hit.id === openId ? '' : hit.id);
    else navigate(`/projects/${hit.id.slice(PROJECT_PREFIX.length)}`);
  };

  const signals = playing.flatMap((c) => buildSignal(c, layout) ?? []);
  return (
    <div
      role="region"
      aria-label="Agent flow map"
      onKeyDown={onKeyDown}
      className="relative h-[70vh] min-h-[480px] min-w-0 overflow-hidden rounded-board border border-line bg-col-bg"
    >
      <FlowCanvas
        scene={scene}
        openId={openId}
        focusId={focusId}
        onHit={onHit}
        onBackground={clearIsolation}
        overlay={<AgentFlowSignals signals={signals} />}
      />

      {isolatedNode !== null && (
        <IsolationBanner name={nodes.find((n) => n.id === isolatedNode)?.name ?? ''} onClear={clearIsolation} />
      )}

      <ul ref={list} aria-label="Agents on the map" className="sr-only">
        {nodes
          .filter((n) => !n.leaving)
          .map((n) => (
            <li
              key={n.id}
              data-node={n.kind}
              data-state={n.state}
              data-stale={n.state === 'stale' ? 'true' : undefined}
            >
              {n.kind === 'project' ? (
                <Link
                  to={`/projects/${n.id.slice(PROJECT_PREFIX.length)}`}
                  onFocus={(e) => setFocusId(e.currentTarget.matches(':focus-visible') ? n.id : null)}
                  onBlur={() => setFocusId(null)}
                >
                  {n.name}
                </Link>
              ) : (
                <button
                  type="button"
                  data-open-control={n.id}
                  aria-label={`Preview ${n.name}`}
                  aria-expanded={n.id === openId}
                  aria-controls={PANEL_ID}
                  onClick={() => openAndIsolate(n.id === openId ? '' : n.id)}
                  onFocus={(e) => setFocusId(e.currentTarget.matches(':focus-visible') ? n.id : null)}
                  onBlur={() => setFocusId(null)}
                >
                  {n.name}
                </button>
              )}{' '}
              {n.stateLabel} {n.role} {n.text} {n.liveLabel} {n.chips.map((c) => c.label).join(', ')}
              {bubbleSources.get(n.id)?.running.map((r) => (
                <span key={r.toolUseId} data-running-tool={r.tool}>
                  {' '}
                  Running: {r.tool} {r.summary}
                </span>
              ))}
              {n.foldable && (
                <button
                  type="button"
                  aria-label={`${n.folded ? 'Expand' : 'Fold'} the branch of ${n.name}`}
                  aria-expanded={!n.folded}
                  onClick={() => onToggle(n.id)}
                  onFocus={(e) => setFocusId(e.currentTarget.matches(':focus-visible') ? n.id : null)}
                  onBlur={() => setFocusId(null)}
                />
              )}
            </li>
          ))}
      </ul>

      <aside
        id={PANEL_ID}
        aria-label="Agent preview"
        hidden={openNode === undefined}
        className="absolute bottom-16 right-3 top-3 z-10 w-[380px] max-w-[calc(100%-24px)] overflow-auto rounded-board border border-line bg-surface"
      >
        {openNode && openId && (
          <AgentFlowNodePreview
            node={openNode}
            row={rowOf(openId)}
            now={now}
            traceOn={traceOn(openNode.agent.projectId)}
            stateOf={stateOf}
            onOpenChild={
              // A folded branch has no child nodes to open.
              folded.has(openId) ? undefined : openAndIsolate
            }
            onClose={() => close(openId)}
          />
        )}
      </aside>
    </div>
  );
}
