/**
 * The agent tree (`/agents?view=tree`): who started whom, from `Agent.parentAgentId`, with a roll-up per branch
 * (cost, agents, live agents, time span). Pure; the UI passes the agents, the cost per agent and the clock.
 */

import type { Agent } from '@awm/shared';
import { type AgentRowState, agentState } from '@/lib/agents/agents';

export type TreeAgent = Pick<
  Agent,
  'id' | 'name' | 'parentAgentId' | 'registeredAt' | 'lastSeenAt' | 'staleAt' | 'removedAt'
>;

/** Totals over a node and all its descendants. */
export interface BranchRollup {
  /** Agents in the branch, the node itself included. */
  agents: number;
  /** Agents of the branch that are live now (not removed). */
  live: number;
  /** Summed measured effort cost in USD (agents without a priced effort count 0). */
  costUsd: number;
  /** Earliest `registeredAt` of the branch (ISO). */
  startedAt: string;
  /** Latest `lastSeenAt` of the branch (ISO). */
  lastSeenAt: string;
}

export interface AgentTreeNode<A extends TreeAgent = TreeAgent> {
  agent: A;
  /** 0 for a root. */
  depth: number;
  /** Registration order (oldest first). */
  children: AgentTreeNode<A>[];
  /** Cost of this agent alone (0 when unknown). */
  ownCostUsd: number;
  rollup: BranchRollup;
  /** Removed agents folded into this node by `pruneAgentTree` (the `N finished` chip); 0 until pruned. */
  finished: number;
}

const time = (iso: string) => {
  const t = Date.parse(iso);
  return Number.isNaN(t) ? 0 : t;
};

const byRegistration = (a: TreeAgent, b: TreeAgent) =>
  time(a.registeredAt) - time(b.registeredAt) || a.id.localeCompare(b.id);

/**
 * Roots = agents without a parent or whose parent is not in the list; children sorted by registration time. Agents
 * that only reach each other through a cycle (the server refuses cycles) are shown as roots, so none is dropped.
 * `costOf` gives the cost of one agent (USD), default 0; the roll-up sums it up the branch.
 */
export function buildAgentTree<A extends TreeAgent>(
  agents: readonly A[],
  opts: { costOf?: (agentId: string) => number | null | undefined; now?: number } = {},
): AgentTreeNode<A>[] {
  const now = opts.now ?? Date.now();
  const ids = new Set(agents.map((a) => a.id));
  const kids = new Map<string, A[]>();
  const roots: A[] = [];
  for (const a of agents) {
    if (a.parentAgentId && a.parentAgentId !== a.id && ids.has(a.parentAgentId)) {
      const list = kids.get(a.parentAgentId) ?? [];
      list.push(a);
      kids.set(a.parentAgentId, list);
    } else roots.push(a);
  }
  const seen = new Set<string>();
  const make = (agent: A, depth: number): AgentTreeNode<A> => {
    seen.add(agent.id);
    const children = (kids.get(agent.id) ?? [])
      .filter((c) => !seen.has(c.id))
      .sort(byRegistration)
      .map((c) => make(c, depth + 1));
    const own = opts.costOf?.(agent.id) ?? 0;
    const isLive = agent.removedAt === null && agentState(agent, now) === 'live';
    const rollup: BranchRollup = {
      agents: 1,
      live: isLive ? 1 : 0,
      costUsd: own,
      startedAt: agent.registeredAt,
      lastSeenAt: agent.lastSeenAt,
    };
    for (const c of children) {
      rollup.agents += c.rollup.agents;
      rollup.live += c.rollup.live;
      rollup.costUsd += c.rollup.costUsd;
      if (time(c.rollup.startedAt) < time(rollup.startedAt)) rollup.startedAt = c.rollup.startedAt;
      if (time(c.rollup.lastSeenAt) > time(rollup.lastSeenAt)) rollup.lastSeenAt = c.rollup.lastSeenAt;
    }
    rollup.costUsd = Math.round(rollup.costUsd * 10_000) / 10_000;
    return { agent, depth, children, ownCostUsd: own, rollup, finished: 0 };
  };
  const out = roots.sort(byRegistration).map((r) => make(r, 0));
  // Cycle members were never reached from a root: show each remaining one as a root.
  // `make` marks its whole branch, so check again before showing each one.
  for (const a of agents.filter((x) => !seen.has(x.id)).sort(byRegistration)) if (!seen.has(a.id)) out.push(make(a, 0));
  return out;
}

const countRemoved = <A extends TreeAgent>(n: AgentTreeNode<A>): number =>
  (n.agent.removedAt !== null ? 1 : 0) + n.children.reduce((sum, c) => sum + countRemoved(c), 0);

/**
 * Hides the nodes `isShown` rejects without re-parenting anything: a rejected node stays as the ancestor of a shown
 * descendant, so the children of a filtered-out agent are not turned into roots. A rejected branch with nothing shown
 * is dropped; its removed (finished) agents are counted in `finished` of the nearest kept ancestor. The roll-ups are
 * left as built, so the cost of a finished or hidden agent stays in its branch totals.
 */
export function pruneAgentTree<A extends TreeAgent>(
  roots: readonly AgentTreeNode<A>[],
  isShown: (agent: A) => boolean,
): AgentTreeNode<A>[] {
  const prune = (n: AgentTreeNode<A>): AgentTreeNode<A> | null => {
    const children: AgentTreeNode<A>[] = [];
    let finished = 0;
    for (const c of n.children) {
      const kept = prune(c);
      if (kept) children.push(kept);
      else finished += countRemoved(c);
    }
    if (!isShown(n.agent) && children.length === 0) return null;
    return { ...n, children, finished };
  };
  return roots.flatMap((r) => prune(r) ?? []);
}

/** `$0.42` below ten dollars, `$12.3` below a hundred, `$120` above; `$0` for nothing. */
export function formatCost(usd: number): string {
  if (usd <= 0) return '$0';
  if (usd < 10) return `$${usd.toFixed(2)}`;
  return usd < 100 ? `$${usd.toFixed(1)}` : `$${Math.round(usd)}`;
}

/** `3 agents` / `1 agent`. */
export function agentsLabel(n: number): string {
  return `${n} ${n === 1 ? 'agent' : 'agents'}`;
}

/** The one-line summary of a folded branch: `3 agents · $0.42`. */
export function branchSummary(r: Pick<BranchRollup, 'agents' | 'costUsd'>): string {
  return `${agentsLabel(r.agents)} · ${formatCost(r.costUsd)}`;
}

/** The folded-branch set after toggling `id` (a new Set; folded ids hide their children). */
export function toggleFolded(folded: ReadonlySet<string>, id: string): Set<string> {
  const next = new Set(folded);
  if (next.has(id)) next.delete(id);
  else next.add(id);
  return next;
}

/** Most folded ids kept in `?folded=`: the URL stays short however large the tree is. */
export const MAX_FOLDED_IN_URL = 50;

/** The folded ids of `?folded=a,b` (null when absent): unique, non-empty, at most {@link MAX_FOLDED_IN_URL}. Pure. */
export function parseFolded(raw: string | null): Set<string> {
  const ids = (raw ?? '')
    .split(',')
    .map((id) => id.trim())
    .filter(Boolean);
  return new Set(ids.slice(0, MAX_FOLDED_IN_URL));
}

/** The `?folded=` value of a folded set ('' for none, the param is then removed), capped like the parser. Pure. */
export function serializeFolded(folded: ReadonlySet<string>): string {
  return [...folded].slice(0, MAX_FOLDED_IN_URL).join(',');
}

/** Agents that need a look: waiting for input, or gone stale. */
export interface Attention {
  waiting: number;
  stale: number;
}

/** One agent's own attention (removed agents count 0). */
export function ownAttention<A extends TreeAgent>(agent: A, stateOf: (agent: A) => AgentRowState): Attention {
  if (agent.removedAt !== null) return { waiting: 0, stale: 0 };
  const s = stateOf(agent);
  return { waiting: s === 'waiting' ? 1 : 0, stale: s === 'stale' ? 1 : 0 };
}

export function sumAttention(items: readonly Attention[]): Attention {
  return items.reduce((a, b) => ({ waiting: a.waiting + b.waiting, stale: a.stale + b.stale }), {
    waiting: 0,
    stale: 0,
  });
}

/** Attention of every agent in the forest, roots included (the project tile). */
export function forestAttention<A extends TreeAgent>(
  roots: readonly AgentTreeNode<A>[],
  stateOf: (agent: A) => AgentRowState,
): Attention {
  const walk = (n: AgentTreeNode<A>): Attention =>
    sumAttention([ownAttention(n.agent, stateOf), ...n.children.map(walk)]);
  return sumAttention(roots.map(walk));
}

/** Attention of the descendants of a node (not the node itself), whether the branch is folded or not. */
export function branchAttention<A extends TreeAgent>(
  node: AgentTreeNode<A>,
  stateOf: (agent: A) => AgentRowState,
): Attention {
  return forestAttention(node.children, stateOf);
}

/** The non-zero chips, waiting first: `3 waiting` / `1 stale`. */
export function attentionChips(a: Attention): { kind: 'waiting' | 'stale'; n: number; label: string }[] {
  const out: { kind: 'waiting' | 'stale'; n: number; label: string }[] = [];
  if (a.waiting > 0) out.push({ kind: 'waiting', n: a.waiting, label: `${a.waiting} waiting` });
  if (a.stale > 0) out.push({ kind: 'stale', n: a.stale, label: `${a.stale} stale` });
  return out;
}

/** Nodes that have children (the only ones that can be folded). */
export function foldableIds<A extends TreeAgent>(roots: readonly AgentTreeNode<A>[]): string[] {
  const out: string[] = [];
  const walk = (n: AgentTreeNode<A>) => {
    if (n.children.length > 0) out.push(n.agent.id);
    n.children.forEach(walk);
  };
  roots.forEach(walk);
  return out;
}

/** A subagent shows only its sub id: `parent/sub-a1b2c3d4` becomes `sub-a1b2c3d4`. */
export function flowNodeName(name: string, isSub: boolean): string {
  if (!isSub) return name;
  const i = name.lastIndexOf('/');
  return i >= 0 ? name.slice(i + 1) : name;
}
