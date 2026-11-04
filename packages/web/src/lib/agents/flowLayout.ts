/**
 * Layout of the agent flow map (`/agents?view=tree`): columns by depth (project tile, agents, subagents ...), nodes
 * stacked top to bottom, every parent centred on its visible children. Pure: the UI passes the forest, the folded
 * set and a height per node (a node opens to a taller preview) and gets x / y per node and an SVG path per link.
 */

import type { AgentTreeNode, TreeAgent } from '@/lib/agents/agentTree';

/** What the layout needs of a node; projects (also those without agents) can be the roots of this forest. */
export interface FlowTreeNode {
  id: string;
  children: FlowTreeNode[];
}

/** The agent forest as a flow forest (ids are agent ids). */
export function flowTreeFromAgents<A extends TreeAgent>(forest: readonly AgentTreeNode<A>[]): FlowTreeNode[] {
  return forest.map((n) => ({ id: n.agent.id, children: flowTreeFromAgents(n.children) }));
}

export interface FlowLayoutOptions {
  /** Ids whose children are hidden. */
  folded?: ReadonlySet<string>;
  /** Height of a node in px; default `defaultHeight`. */
  heightOf?: (id: string) => number;
  defaultHeight?: number;
  nodeWidth?: number;
  /** Horizontal space between two columns. */
  columnGap?: number;
  /** Vertical space between two nodes of a column. */
  rowGap?: number;
}

export interface FlowNodeLayout {
  id: string;
  parentId: string | null;
  depth: number;
  /** Top-left corner. */
  x: number;
  y: number;
  width: number;
  height: number;
  /** False for a descendant of a folded node: it sits on its parent's position (slides in / out from there). */
  visible: boolean;
}

export interface FlowLinkLayout {
  /** `${parentId}>${childId}` */
  id: string;
  parentId: string;
  childId: string;
  /** SVG path from the parent's right edge to the child's left edge. */
  path: string;
  /** The same curve from the child back to the parent: signals travel along it. */
  reversePath: string;
}

export interface FlowLayout {
  nodes: FlowNodeLayout[];
  byId: Map<string, FlowNodeLayout>;
  /** Links between visible nodes only. */
  links: FlowLinkLayout[];
  width: number;
  height: number;
}

/** The content height of the open node, measured in the browser. */
export interface MeasuredNode {
  id: string;
  height: number;
}

/** Height the layout gives a node: `base`, or the measured content of the open node when that is taller. */
export function flowNodeLayoutHeight(
  id: string,
  base: number,
  openId: string | null,
  measured: MeasuredNode | null,
): number {
  return id === openId && measured?.id === id ? Math.max(base, measured.height) : base;
}

/** The next measurement: `prev` itself (so no re-render) unless the height moved by 1px or more. */
export function nextMeasuredNode(prev: MeasuredNode | null, id: string, height: number): MeasuredNode {
  return prev?.id === id && Math.abs(prev.height - height) < 1 ? prev : { id, height };
}

/** True when the node overlaps the vertical window `top`..`bottom` (layout coordinates). */
export function inScrollWindow(
  node: Pick<FlowNodeLayout, 'y' | 'height'>,
  win: { top: number; bottom: number },
): boolean {
  return node.y + node.height >= win.top && node.y <= win.bottom;
}

export function layoutFlow(forest: readonly FlowTreeNode[], opts: FlowLayoutOptions = {}): FlowLayout {
  const folded = opts.folded ?? new Set<string>();
  const defaultHeight = opts.defaultHeight ?? 56;
  const heightOf = opts.heightOf ?? (() => defaultHeight);
  const width = opts.nodeWidth ?? 220;
  const columnGap = opts.columnGap ?? 80;
  const rowGap = opts.rowGap ?? 16;

  const nodes: FlowNodeLayout[] = [];
  const byId = new Map<string, FlowNodeLayout>();
  /** Bottom edge of the last node placed in each column. */
  const bottoms: number[] = [];

  const add = (id: string, parentId: string | null, depth: number, visible: boolean): FlowNodeLayout => {
    const n: FlowNodeLayout = {
      id,
      parentId,
      depth,
      x: depth * (width + columnGap),
      y: 0,
      width,
      height: Math.max(1, heightOf(id)),
      visible,
    };
    nodes.push(n);
    byId.set(id, n);
    return n;
  };

  /** Moves a placed subtree down; its nodes are the last of their columns, so the column bottoms follow. */
  const shift = (list: FlowNodeLayout[], dy: number) => {
    for (const n of list) {
      n.y += dy;
      bottoms[n.depth] = Math.max(bottoms[n.depth] ?? Number.NEGATIVE_INFINITY, n.y + n.height);
    }
  };

  /** Descendants of a folded node: not visible, on the position of the folded node. */
  const addHidden = (tree: FlowTreeNode, depth: number, at: FlowNodeLayout) => {
    for (const c of tree.children) {
      const n = add(c.id, tree.id, depth + 1, false);
      n.x = at.x;
      n.y = at.y;
      addHidden(c, depth + 1, at);
    }
  };

  const place = (tree: FlowTreeNode, parentId: string | null, depth: number): FlowNodeLayout[] => {
    const node = add(tree.id, parentId, depth, true);
    const subtree = [node];
    const isFolded = folded.has(tree.id);
    const placed = isFolded ? [] : tree.children.map((c) => place(c, tree.id, depth + 1));
    for (const p of placed) subtree.push(...p);
    const above = bottoms[depth];
    const minTop = above === undefined ? 0 : above + rowGap;
    if (placed.length === 0) {
      node.y = minTop;
    } else {
      const first = placed[0][0];
      const last = placed[placed.length - 1][0];
      const centre = (first.y + first.height / 2 + last.y + last.height / 2) / 2;
      node.y = centre - node.height / 2;
      if (node.y < minTop) {
        // Would hit the node above: move the whole branch down instead of squeezing the parent.
        const dy = minTop - node.y;
        node.y = minTop;
        shift(subtree.slice(1), dy);
      }
    }
    bottoms[depth] = Math.max(above ?? Number.NEGATIVE_INFINITY, node.y + node.height);
    if (isFolded) addHidden(tree, depth, node);
    return subtree;
  };

  for (const root of forest) place(root, null, 0);

  // A branch centred on tall children can start above 0: normalise so the topmost visible node is at 0.
  const top = Math.min(0, ...nodes.filter((n) => n.visible).map((n) => n.y));
  if (top < 0) for (const n of nodes) n.y -= top;

  const links: FlowLinkLayout[] = [];
  for (const n of nodes) {
    if (!n.visible || n.parentId === null) continue;
    const p = byId.get(n.parentId);
    if (!p) continue;
    const x1 = p.x + p.width;
    const y1 = p.y + p.height / 2;
    const x2 = n.x;
    const y2 = n.y + n.height / 2;
    const mid = (x1 + x2) / 2;
    links.push({
      id: `${p.id}>${n.id}`,
      parentId: p.id,
      childId: n.id,
      path: `M ${x1} ${y1} C ${mid} ${y1}, ${mid} ${y2}, ${x2} ${y2}`,
      reversePath: `M ${x2} ${y2} C ${mid} ${y2}, ${mid} ${y1}, ${x1} ${y1}`,
    });
  }

  const visible = nodes.filter((n) => n.visible);
  return {
    nodes,
    byId,
    links,
    width: visible.reduce((m, n) => Math.max(m, n.x + n.width), 0),
    height: visible.reduce((m, n) => Math.max(m, n.y + n.height), 0),
  };
}
