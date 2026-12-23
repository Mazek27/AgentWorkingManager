import { type FlowChange, type FlowHop, flowHops } from '@/lib/agents/flowChanges';
import type { FlowLayout } from '@/lib/agents/flowLayout';

/** Time a dot needs for one link (the `awm-travel` keyframes use the same). */
export const SIGNAL_HOP_MS = 550;
/** The receiver ring (`awm-node-ring`). */
export const SIGNAL_RING_MS = 700;
const PROJECT_PREFIX = 'project:';

export interface SignalHop {
  /** SVG path the dot follows (the link's path, or its reversePath for a climbing hop). */
  path: string;
  delayMs: number;
}

export interface Signal {
  key: string;
  kind: FlowChange['kind'];
  hops: SignalHop[];
  /** Rect of the node that rings once the dot arrives; null for none (not shown, or no receiver). */
  ring: { x: number; y: number; width: number; height: number; delayMs: number } | null;
  /** Time until everything of this signal has played. */
  totalMs: number;
}

/** The hops of a change including the one between the project tile and the root agent (a path stops at the root). */
function hopsWithTile(change: FlowChange): FlowHop[] {
  const hops = flowHops(change);
  const climbs = change.kind === 'finish' || change.kind === 'ask';
  const tileHop = (rootId: string, reverse: boolean): FlowHop => ({
    linkId: `${PROJECT_PREFIX}${change.projectId}>${rootId}`,
    from: `${PROJECT_PREFIX}${change.projectId}`,
    to: rootId,
    reverse,
  });
  if (climbs) hops.push(tileHop(change.path[change.path.length - 1] as string, true));
  else if (change.kind === 'answer') hops.unshift(tileHop(change.path[0] as string, false));
  else if (change.kind === 'spawn' && change.parentId === null) hops.unshift(tileHop(change.agentId, false));
  return hops;
}

/**
 * The visuals of one change on the current layout. Hops whose link is not on the map (a folded branch) are skipped,
 * a receiver that is not visible gets no ring. Null when nothing is left to show.
 */
export function buildSignal(change: FlowChange, layout: FlowLayout): Signal | null {
  const byLink = new Map(layout.links.map((l) => [l.id, l]));
  const hops: SignalHop[] = [];
  let slots = 0;
  for (const h of hopsWithTile(change)) {
    const link = byLink.get(h.linkId);
    if (link) hops.push({ path: h.reverse ? link.reversePath : link.path, delayMs: slots * SIGNAL_HOP_MS });
    // A finish keeps the slot of a missing link: the finished node drops out mid-signal, the rest must not restart.
    if (link || change.kind === 'finish') slots += 1;
  }
  const arriveMs = slots * SIGNAL_HOP_MS;
  const node = change.receiverId ? layout.byId.get(change.receiverId) : undefined;
  const ring =
    node?.visible === true ? { x: node.x, y: node.y, width: node.width, height: node.height, delayMs: arriveMs } : null;
  if (hops.length === 0 && ring === null) return null;
  return { key: change.key, kind: change.kind, hops, ring, totalMs: arriveMs + (ring ? SIGNAL_RING_MS : 0) };
}
