/**
 * The Graph tab's dependency DAG (pure): which tasks and `blockedBy` edges are shown, a layered layout (longest path
 * from the sources via Kahn's order, barycenter ordering inside the layers, fixed geometry: 200×84 node cards in
 * columns 270px apart), the critical path, the blocked chain (edges downstream of a `blocked` task, drawn red) and
 * the client-side checks before a new edge is proposed. No layout library: the graphs are small (one project) and
 * the server forbids cycles; should one reach the client anyway, nothing here loops forever.
 *
 * Edges are `[from, to]` = `[prerequisite, dependent]`: `to.blockedBy` contains `from`, drawn left to right.
 * Task relations (relates / duplicates) are drawn on top as extra edges; they never take part in the layers, the
 * ordering, the critical path or the connect checks.
 */
import { MAX_DEPENDENCIES, type TaskGraphNode, type TaskRelationEdge } from '@awm/shared';

/** Node card (px): the design's 200×84 HTML cards. */
export const NODE_W = 200;
export const NODE_H = 84;
/** Horizontal gap between layers (cards at x 0 / 270 / 540 ...), vertical gap between rows (px). */
export const LAYER_GAP = 70;
export const ROW_GAP = 20;
/** Margin around the graph: room for the outline rings and the drag handle on a node's right edge. */
export const GRAPH_PAD = 12;

export interface GraphNode {
  id: string;
  task: TaskGraphNode;
  layer: number;
  order: number;
  x: number;
  y: number;
  critical: boolean;
  /** Prerequisites outside this view (hidden done, other milestone, archived); dependents outside the list are unknown. */
  hiddenEdges: number;
  /** Dependents count: the shown tasks that wait for this one (its outgoing shown edges; the `N blocks` chip). */
  blocks: number;
}

export interface GraphEdge {
  from: string;
  to: string;
  critical: boolean;
  /**
   * The edge is part of the blocked chain (drawn red): `from` is `blocked`, or waits (transitively, over the shown
   * edges) on a `blocked` task, so everything behind it is held up.
   */
  blockedChain: boolean;
  /** SVG path (`M ... C ...`): from the right side of `from` to the left side of `to`. */
  path: string;
  /** An end of the edge sits on a cycle (or behind one): the layout could not place it (drawn dashed). */
  broken: boolean;
}

/** A relation between two shown tasks (`duplicates`: `from` = the duplicate, `to` = the original). */
export interface GraphRelationEdge {
  from: string;
  to: string;
  kind: TaskRelationEdge['kind'];
  /** SVG path: a curve between two layers, an arc on the right side inside one layer. */
  path: string;
}

export interface GraphLayout {
  nodes: GraphNode[];
  edges: GraphEdge[];
  relationEdges: GraphRelationEdge[];
  /** Visible tasks without any dependency at all (listed below the graph). */
  unlinked: TaskGraphNode[];
  width: number;
  height: number;
}

type Edge = readonly [from: string, to: string];

/** Key of an edge in the critical-path set. */
export const edgeKey = (from: string, to: string) => `${from}->${to}`;

/** Every edge of `tasks` (prerequisite -> dependent), in task order then `blockedBy` order. */
function allEdges(tasks: readonly TaskGraphNode[]): Array<[string, string]> {
  return tasks.flatMap((t) => t.blockedBy.map((dep): [string, string] => [dep, t.id]));
}

/**
 * What the graph shows: the tasks left after "hide done" (`showDone` false drops `done` ones), the edges between two
 * of them, per shown task the number of its edges whose other end is not shown (`hidden`: a hidden done task, or a
 * prerequisite outside the fetched list), and the shown tasks with no edge at all (`unlinked`, not graph nodes). A
 * task whose only edges are hidden stays a node (with its "+N" marker). A shown task related (`opts.relations`) to
 * another shown task is a node too; relations to a task that is not shown add nothing (not to `hidden`).
 */
export function buildGraph(
  tasks: readonly TaskGraphNode[],
  opts: { showDone: boolean; relations?: readonly TaskRelationEdge[] },
): {
  nodes: TaskGraphNode[];
  edges: Array<[from: string, to: string]>;
  hidden: Map<string, number>;
  unlinked: TaskGraphNode[];
} {
  const shown = tasks.filter((t) => opts.showDone || t.status !== 'done');
  const shownIds = new Set(shown.map((t) => t.id));
  const edges: Array<[string, string]> = [];
  const hidden = new Map<string, number>();
  const linked = new Set<string>();
  const bump = (id: string) => hidden.set(id, (hidden.get(id) ?? 0) + 1);

  for (const [from, to] of allEdges(tasks)) {
    const fromShown = shownIds.has(from);
    const toShown = shownIds.has(to);
    if (fromShown && toShown) {
      edges.push([from, to]);
      linked.add(from).add(to);
    } else if (toShown) {
      // The prerequisite is a hidden done task or not in the list at all (other milestone, archived).
      bump(to);
    } else if (fromShown) {
      // The dependent is a hidden done task (edges come from the fetched tasks' `blockedBy`).
      bump(from);
    }
  }
  const related = new Set<string>();
  for (const r of opts.relations ?? []) {
    if (r.taskId !== r.relatedTaskId && shownIds.has(r.taskId) && shownIds.has(r.relatedTaskId))
      related.add(r.taskId).add(r.relatedTaskId);
  }
  const isNode = (id: string) => linked.has(id) || hidden.has(id) || related.has(id);
  const nodes = shown.filter((t) => isNode(t.id));
  const unlinked = shown.filter((t) => !isNode(t.id));
  return { nodes, edges, hidden, unlinked };
}

/** Successor / predecessor lists of `ids` over the edges between them. */
function adjacency(ids: readonly string[], edges: ReadonlyArray<Edge>) {
  const known = new Set(ids);
  const succ = new Map<string, string[]>(ids.map((id) => [id, []]));
  const pred = new Map<string, string[]>(ids.map((id) => [id, []]));
  for (const [from, to] of edges) {
    if (!known.has(from) || !known.has(to) || from === to) continue;
    succ.get(from)!.push(to);
    pred.get(to)!.push(from);
  }
  return { succ, pred };
}

/** Kahn's topological order of `ids`; nodes on (or behind) a cycle are never released and are left out. */
function topoOrder(
  ids: readonly string[],
  edges: ReadonlyArray<Edge>,
): { order: string[]; succ: Map<string, string[]>; pred: Map<string, string[]> } {
  const { succ, pred } = adjacency(ids, edges);
  const indegree = new Map(ids.map((id) => [id, pred.get(id)!.length]));
  const queue = ids.filter((id) => indegree.get(id) === 0);
  const order: string[] = [];
  for (let i = 0; i < queue.length; i++) {
    const id = queue[i]!;
    order.push(id);
    for (const next of succ.get(id)!) {
      const left = indegree.get(next)! - 1;
      indegree.set(next, left);
      if (left === 0) queue.push(next);
    }
  }
  return { order, succ, pred };
}

/**
 * Layer of each node = the longest path to it from a source (prerequisites left of their dependents). Nodes that
 * Kahn's algorithm cannot release (on a cycle, or downstream of one) go to layer 0 and are reported in `cyclic`.
 */
export function assignLayers(
  ids: readonly string[],
  edges: ReadonlyArray<[string, string]>,
): { layer: Map<string, number>; cyclic: Set<string> } {
  const { order, pred } = topoOrder(ids, edges);
  const layer = new Map<string, number>();
  for (const id of order) {
    const before = pred.get(id)!.map((p) => layer.get(p)! + 1);
    layer.set(id, Math.max(0, ...before));
  }
  const cyclic = new Set(ids.filter((id) => !layer.has(id)));
  for (const id of cyclic) layer.set(id, 0);
  return { layer, cyclic };
}

/**
 * Order inside each layer: start by board `position`, then `sweeps` alternating passes (down, up, down, ...) sort
 * each layer by the barycenter of its neighbours' indices (predecessors on the way down, successors on the way up;
 * every neighbour counts, also across several layers). A node without such neighbours keeps its index; ties go to
 * the smaller board position. Returns new arrays.
 */
export function orderLayers(
  layers: string[][],
  edges: ReadonlyArray<[string, string]>,
  position: Map<string, number>,
  sweeps = 4,
): string[][] {
  const pos = (id: string) => position.get(id) ?? Number.MAX_SAFE_INTEGER;
  const byPosition = (a: string, b: string) => pos(a) - pos(b) || (a < b ? -1 : a > b ? 1 : 0);
  const result = layers.map((l) => [...l].sort(byPosition));
  const { succ, pred } = adjacency(result.flat(), edges);
  const index = new Map<string, number>();
  const reindex = (layer: string[]) => layer.forEach((id, i) => index.set(id, i));
  result.forEach(reindex);

  const sortLayer = (li: number, neighbours: Map<string, string[]>) => {
    const layer = result[li]!;
    const bary = new Map(
      layer.map((id) => {
        const ns = neighbours.get(id)!;
        return [id, ns.length ? ns.reduce((s, n) => s + index.get(n)!, 0) / ns.length : index.get(id)!];
      }),
    );
    layer.sort((a, b) => bary.get(a)! - bary.get(b)! || byPosition(a, b));
    reindex(layer);
  };

  for (let s = 0; s < sweeps; s++) {
    if (s % 2 === 0) for (let li = 1; li < result.length; li++) sortLayer(li, pred);
    else for (let li = result.length - 2; li >= 0; li--) sortLayer(li, succ);
  }
  return result;
}

/**
 * The critical path: the longest chain (by node count, at least two) of unfinished tasks (status not `done`) over
 * the edges between them. Ties: the chain whose first node has the smaller board position. Nodes on a cycle are
 * never part of it. Returns its node ids and edge keys (`edgeKey`); both empty without any such chain.
 */
export function criticalPath(
  tasks: readonly TaskGraphNode[],
  edges: ReadonlyArray<[string, string]>,
): { nodes: Set<string>; edges: Set<string> } {
  const open = tasks.filter((t) => t.status !== 'done');
  const position = new Map(open.map((t) => [t.id, t.position]));
  const ids = open.map((t) => t.id);
  const { order, pred } = topoOrder(ids, edges);

  // Best chain ending at each node: its length, the position of its first node, the previous node.
  const best = new Map<string, { len: number; startPos: number; prev: string | null }>();
  const better = (a: { len: number; startPos: number }, b: { len: number; startPos: number }) =>
    a.len > b.len || (a.len === b.len && a.startPos < b.startPos);
  for (const id of order) {
    let cur = { len: 1, startPos: position.get(id)!, prev: null as string | null };
    for (const p of pred.get(id)!) {
      const bp = best.get(p)!;
      const cand = { len: bp.len + 1, startPos: bp.startPos, prev: p };
      if (better(cand, cur)) cur = cand;
    }
    best.set(id, cur);
  }

  let end: string | null = null;
  for (const id of order) {
    if (end === null || better(best.get(id)!, best.get(end)!)) end = id;
  }
  const nodes = new Set<string>();
  const edgeKeys = new Set<string>();
  if (end === null || best.get(end)!.len < 2) return { nodes, edges: edgeKeys };
  for (let id: string | null = end; id !== null; id = best.get(id)!.prev) {
    nodes.add(id);
    const prev = best.get(id)!.prev;
    if (prev !== null) edgeKeys.add(edgeKey(prev, id));
  }
  return { nodes, edges: edgeKeys };
}

/**
 * The tasks held up by a `blocked` one: every `blocked` task in `tasks` plus every task downstream of one over
 * `edges` (prerequisite -> dependent). Visits each node once, so it terminates on cycles.
 */
export function blockedChainNodes(tasks: readonly TaskGraphNode[], edges: ReadonlyArray<Edge>): Set<string> {
  const { succ } = adjacency(
    tasks.map((t) => t.id),
    edges,
  );
  const stuck = new Set<string>();
  const stack = tasks.filter((t) => t.status === 'blocked').map((t) => t.id);
  while (stack.length) {
    const id = stack.pop()!;
    if (stuck.has(id)) continue;
    stuck.add(id);
    stack.push(...succ.get(id)!);
  }
  return stuck;
}

/** Cubic Bézier from the right middle of the source box to the left middle of the target box. */
function edgePath(from: { x: number; y: number }, to: { x: number; y: number }): string {
  const sx = from.x + NODE_W;
  const sy = from.y + NODE_H / 2;
  const tx = to.x;
  const ty = to.y + NODE_H / 2;
  const dx = Math.max(40, (tx - sx) / 2);
  return `M ${sx} ${sy} C ${sx + dx} ${sy}, ${tx - dx} ${ty}, ${tx} ${ty}`;
}

/** Control-point offset of a same-layer relation arc, and the extra offset per further arc in the same layer. */
const ARC_BULGE = 40;
const ARC_STEP = 12;

/**
 * Path of a relation: a cubic curve from the right side of the left node to the left side of the right one, or, inside
 * one layer, an arc on the right side between the two nodes' right edges.
 */
export function relationPath(a: { x: number; y: number }, b: { x: number; y: number }, bulge = ARC_BULGE): string {
  if (a.x === b.x) {
    const [top, bottom] = a.y <= b.y ? [a, b] : [b, a];
    const x = top.x + NODE_W;
    const y1 = top.y + NODE_H / 2;
    const y2 = bottom.y + NODE_H / 2;
    return `M ${x} ${y1} C ${x + bulge} ${y1}, ${x + bulge} ${y2}, ${x} ${y2}`;
  }
  return a.x < b.x ? edgePath(a, b) : edgePath(b, a);
}

/** The whole graph: shown tasks and edges (`buildGraph`), layers, order, geometry and the critical path. */
export function layoutGraph(
  tasks: readonly TaskGraphNode[],
  opts: { showDone: boolean; relations?: readonly TaskRelationEdge[] },
): GraphLayout {
  const g = buildGraph(tasks, opts);
  const ids = g.nodes.map((t) => t.id);
  const { layer, cyclic } = assignLayers(ids, g.edges);
  const layerCount = ids.length ? Math.max(...ids.map((id) => layer.get(id)!)) + 1 : 0;
  const layers: string[][] = Array.from({ length: layerCount }, () => []);
  for (const id of ids) layers[layer.get(id)!]!.push(id);
  const ordered = orderLayers(layers, g.edges, new Map(g.nodes.map((t) => [t.id, t.position])));
  const crit = criticalPath(g.nodes, g.edges);
  const stuck = blockedChainNodes(g.nodes, g.edges);
  const byId = new Map(g.nodes.map((t) => [t.id, t]));

  const nodes: GraphNode[] = ordered.flatMap((ids, li) =>
    ids.map((id, order) => ({
      id,
      task: byId.get(id)!,
      layer: li,
      order,
      x: GRAPH_PAD + li * (NODE_W + LAYER_GAP),
      y: GRAPH_PAD + order * (NODE_H + ROW_GAP),
      critical: crit.nodes.has(id),
      hiddenEdges: g.hidden.get(id) ?? 0,
      blocks: g.edges.filter(([from]) => from === id).length,
    })),
  );
  const at = new Map(nodes.map((n) => [n.id, n]));
  const edges: GraphEdge[] = g.edges.map(([from, to]) => ({
    from,
    to,
    critical: crit.edges.has(edgeKey(from, to)),
    blockedChain: stuck.has(from),
    path: edgePath(at.get(from)!, at.get(to)!),
    broken: cyclic.has(from) || cyclic.has(to),
  }));
  const seen = new Set<string>();
  const relationEdges: GraphRelationEdge[] = [];
  const arcsInLayer = new Map<number, number>();
  let maxBulge = 0;
  for (const r of opts.relations ?? []) {
    const a = at.get(r.taskId);
    const b = at.get(r.relatedTaskId);
    const key = `${r.kind}:${r.taskId}->${r.relatedTaskId}`;
    if (!a || !b || a === b || seen.has(key)) continue;
    seen.add(key);
    let bulge = ARC_BULGE;
    if (a.x === b.x) {
      const n = arcsInLayer.get(a.layer) ?? 0;
      arcsInLayer.set(a.layer, n + 1);
      bulge += ARC_STEP * n;
      maxBulge = Math.max(maxBulge, bulge);
    }
    relationEdges.push({ from: r.taskId, to: r.relatedTaskId, kind: r.kind, path: relationPath(a, b, bulge) });
  }
  const rows = Math.max(0, ...ordered.map((l) => l.length));
  return {
    nodes,
    edges,
    relationEdges,
    unlinked: g.unlinked,
    // Same-layer relation arcs bulge (staggered, 30px and more) right of the node: room for them in the last layer.
    width: layerCount
      ? 2 * GRAPH_PAD +
        layerCount * NODE_W +
        (layerCount - 1) * LAYER_GAP +
        (relationEdges.length ? Math.max(24, Math.ceil(maxBulge * 0.75) + 4) : 0)
      : 0,
    height: rows ? 2 * GRAPH_PAD + rows * NODE_H + (rows - 1) * ROW_GAP : 0,
  };
}

/** Whether `target` waits on `start`, directly or through other tasks (walks `blockedBy`; safe on cycles). */
function waitsOn(target: TaskGraphNode, start: string, byId: Map<string, TaskGraphNode>): boolean {
  const seen = new Set<string>();
  const stack = [...target.blockedBy];
  while (stack.length) {
    const id = stack.pop()!;
    if (id === start) return true;
    if (seen.has(id)) continue;
    seen.add(id);
    stack.push(...(byId.get(id)?.blockedBy ?? []));
  }
  return false;
}

/**
 * Why `to` cannot be made to wait for `from` (a new `blockedBy` edge from -> to), checked before asking: the same
 * task, an existing edge, `to` already at `MAX_DEPENDENCIES`, or `from` already waiting on `to` (the edge would
 * close a cycle). Null = OK to ask; the server stays the authority (it rejects cycles with 409).
 */
export function connectProblem(from: string, to: string, tasks: readonly TaskGraphNode[]): string | null {
  if (from === to) return 'A task cannot wait for itself.';
  const byId = new Map(tasks.map((t) => [t.id, t]));
  const a = byId.get(from);
  const b = byId.get(to);
  if (!a || !b) return 'That task is not in this view any more.';
  if (b.blockedBy.includes(from)) return `#${to} already waits for #${from}.`;
  if (b.blockedBy.length >= MAX_DEPENDENCIES)
    return `#${to} already waits for ${MAX_DEPENDENCIES} tasks (the maximum).`;
  if (waitsOn(a, to, byId)) return `#${from} already waits for #${to}, so this would close a cycle.`;
  return null;
}

/**
 * The `PATCH /api/tasks/:id` that makes `to` wait for `from`, built from `tasks` as they are now (call it at save
 * time, not with a snapshot from the drop: `blockedBy` replaces the list, so a stale copy would drop a prerequisite
 * added meanwhile). The dependent `to` gets `[...its current blockedBy, from]`; `connectProblem` runs again first.
 */
export function connectPatch(
  from: string,
  to: string,
  tasks: readonly TaskGraphNode[],
): { ok: true; id: string; blockedBy: string[] } | { ok: false; problem: string } {
  const problem = connectProblem(from, to, tasks);
  if (problem) return { ok: false, problem };
  const dependent = tasks.find((t) => t.id === to)!;
  return { ok: true, id: to, blockedBy: [...dependent.blockedBy, from] };
}

/** Keyboard connect: the task picked as the prerequisite (Enter on its handle), or null. */
export type KeyConnect = { from: string } | null;

/**
 * One keyboard pick on the Graph tab (Enter on a handle, or on a task while a prerequisite is picked): the first pick
 * chooses the prerequisite, picking it again cancels, picking another task proposes the edge "`to` waits for `from`"
 * (checked by the caller with `connectProblem`, like a drop).
 */
export function keyConnectStep(
  state: KeyConnect,
  id: string,
): { next: KeyConnect; edge?: { from: string; to: string } } {
  if (!state) return { next: { from: id } };
  if (state.from === id) return { next: null };
  return { next: null, edge: { from: state.from, to: id } };
}

/** Tooltip of a task's connect handle (graph node and unlinked row). */
export const handleTip = 'Drag to another task, or press Enter and pick it, to make it wait for this one';

/** `aria-label` of a task's connect handle: what Enter does now (the task key when it has one, else `#id`). */
export function handleKeyLabel(id: string, picked: boolean, key?: string | null): string {
  return picked
    ? `${key ?? `#${id}`} is picked as the prerequisite: press Enter to cancel`
    : 'Drag, or press Enter, to make another task wait for this one';
}

/** Added to a task's `aria-label` while a prerequisite is picked: Enter on the task makes it wait for that one. */
export function pickLabel(from: string, fromKey?: string | null): string {
  return `press Enter to make it wait for ${fromKey ?? `#${from}`}`;
}
