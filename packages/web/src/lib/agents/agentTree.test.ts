import { describe, expect, it } from 'vitest';
import {
  type AgentTreeNode,
  agentsLabel,
  attentionChips,
  branchAttention,
  branchSummary,
  buildAgentTree,
  flowNodeName,
  foldableIds,
  forestAttention,
  formatCost,
  MAX_FOLDED_IN_URL,
  ownAttention,
  parseFolded,
  pruneAgentTree,
  serializeFolded,
  sumAttention,
  type TreeAgent,
  toggleFolded,
} from './agentTree';

const NOW = Date.parse('2026-01-01T12:00:00.000Z');
const iso = (msAgo: number) => new Date(NOW - msAgo).toISOString();
const ag = (id: string, parent: string | null, regAgo: number, seenAgo = 5_000, over: Partial<TreeAgent> = {}) =>
  ({
    id,
    name: id,
    parentAgentId: parent,
    registeredAt: iso(regAgo),
    lastSeenAt: iso(seenAgo),
    staleAt: null,
    removedAt: null,
    ...over,
  }) satisfies TreeAgent;

const ids = (n: AgentTreeNode): string[] => [n.agent.id, ...n.children.flatMap(ids)];

describe('buildAgentTree', () => {
  it('roots are agents without a parent or with a missing one; children sorted by registration', () => {
    const t = buildAgentTree(
      [
        ag('c2', 'main', 1_000),
        ag('main', null, 100_000),
        ag('c1', 'main', 50_000),
        ag('orphan', 'gone', 90_000),
        ag('g1', 'c1', 10_000),
      ],
      { now: NOW },
    );
    expect(t.map((n) => n.agent.id)).toEqual(['main', 'orphan']);
    const main = t[0]!;
    expect(main.children.map((n) => n.agent.id)).toEqual(['c1', 'c2']);
    expect(main.children[0]!.children.map((n) => n.agent.id)).toEqual(['g1']);
    expect(main.children[0]!.children[0]!.depth).toBe(2);
  });

  it('rolls cost, agents, live count and the time span up the branch', () => {
    const cost = new Map([
      ['main', 1],
      ['c1', 0.25],
      ['g1', 0.5],
      ['c2', 2],
    ]);
    const t = buildAgentTree(
      [
        ag('main', null, 100_000, 1_000),
        ag('c1', 'main', 50_000, 3_000_000),
        ag('g1', 'c1', 10_000, 900),
        ag('c2', 'main', 5_000, 2_000, { removedAt: iso(1) }),
      ],
      { now: NOW, costOf: (id) => cost.get(id) },
    );
    const main = t[0]!;
    const c1 = main.children[0]!;
    expect(c1.rollup).toMatchObject({ agents: 2, costUsd: 0.75, live: 1 });
    expect(main.rollup).toMatchObject({ agents: 4, costUsd: 3.75, live: 2, startedAt: iso(100_000) });
    expect(main.rollup.lastSeenAt).toBe(iso(900));
    expect(main.ownCostUsd).toBe(1);
  });

  it('keeps every agent even in a cycle, and a self parent is a root', () => {
    const t = buildAgentTree([ag('a', 'b', 3), ag('b', 'a', 2), ag('s', 's', 1)], { now: NOW });
    expect(t.flatMap(ids).sort()).toEqual(['a', 'b', 's']);
  });

  it('a missing cost counts 0', () => {
    expect(buildAgentTree([ag('a', null, 1)], { now: NOW })[0]!.rollup.costUsd).toBe(0);
  });
});

describe('labels and fold helpers', () => {
  it('formats cost, count and the branch summary', () => {
    expect(formatCost(0)).toBe('$0');
    expect(formatCost(0.4213)).toBe('$0.42');
    expect(formatCost(12.34)).toBe('$12.3');
    expect(formatCost(250.6)).toBe('$251');
    expect(agentsLabel(1)).toBe('1 agent');
    expect(branchSummary({ agents: 3, costUsd: 0.5 })).toBe('3 agents · $0.50');
  });

  it('toggles folded ids without mutating and lists the foldable nodes', () => {
    const a = new Set<string>();
    const b = toggleFolded(a, 'x');
    expect([...a]).toEqual([]);
    expect([...b]).toEqual(['x']);
    expect(toggleFolded(b, 'x').size).toBe(0);
    const t = buildAgentTree([ag('m', null, 3), ag('c', 'm', 2), ag('d', null, 1)], { now: NOW });
    expect(foldableIds(t)).toEqual(['m']);
  });

  it('reads and writes the folded ids of ?folded= (unique, capped, empty for none)', () => {
    expect([...parseFolded('a,b,,a')]).toEqual(['a', 'b']);
    expect(parseFolded(null).size).toBe(0);
    expect(serializeFolded(new Set(['a', 'b']))).toBe('a,b');
    expect(serializeFolded(new Set())).toBe('');
    const many = Array.from({ length: MAX_FOLDED_IN_URL + 20 }, (_, i) => `i${i}`);
    expect(parseFolded(many.join(',')).size).toBe(MAX_FOLDED_IN_URL);
    expect(serializeFolded(new Set(many)).split(',')).toHaveLength(MAX_FOLDED_IN_URL);
  });
});

describe('pruneAgentTree', () => {
  const done = { removedAt: iso(1_000) };
  const costOf = (id: string) => ({ m: 1, c: 2, k: 4 })[id] ?? 0;

  it('keeps a finished child in the roll-up and folds it into an N finished chip', () => {
    const built = buildAgentTree([ag('m', null, 9), ag('c', 'm', 8), ag('k', 'm', 7, 5_000, done)], {
      now: NOW,
      costOf,
    });
    const [m] = pruneAgentTree(built, (a) => a.removedAt === null);
    expect(m!.children.map((n) => n.agent.id)).toEqual(['c']);
    expect(m!.finished).toBe(1);
    expect(m!.rollup.costUsd).toBe(7);
    expect(m!.rollup.agents).toBe(3);
  });

  it('keeps a filtered-out parent as the ancestor of a shown child instead of making it a root', () => {
    const built = buildAgentTree([ag('m', null, 9), ag('c', 'm', 8), ag('g', 'c', 7)], { now: NOW });
    const t = pruneAgentTree(built, (a) => a.id === 'g');
    expect(t.map((n) => n.agent.id)).toEqual(['m']);
    expect(ids(t[0]!)).toEqual(['m', 'c', 'g']);
  });

  it('drops a rejected branch with nothing shown', () => {
    const built = buildAgentTree([ag('m', null, 9), ag('c', 'm', 8)], { now: NOW });
    expect(pruneAgentTree(built, () => false)).toEqual([]);
  });
});

describe('attention roll-up', () => {
  const states: Record<string, 'live' | 'waiting' | 'idle' | 'stale'> = {
    root: 'waiting',
    a: 'live',
    b: 'stale',
    g: 'waiting',
    gone: 'waiting',
  };
  const stateOf = (a: TreeAgent) => states[a.id] ?? 'idle';
  const tree = () =>
    buildAgentTree(
      [
        ag('root', null, 9_000),
        ag('a', 'root', 8_000),
        ag('b', 'root', 7_000),
        ag('g', 'a', 6_000),
        ag('gone', 'b', 5_000, 5_000, { removedAt: iso(1) }),
      ],
      { now: NOW },
    );

  it('branchAttention counts descendants only, ignoring removed agents', () => {
    const root = tree()[0];
    expect(branchAttention(root, stateOf)).toEqual({ waiting: 1, stale: 1 });
    expect(branchAttention(root.children[1], stateOf)).toEqual({ waiting: 0, stale: 0 });
  });

  it('is independent of folding: a branch reports a waiting grandchild', () => {
    expect(branchAttention(tree()[0].children[0], stateOf)).toEqual({ waiting: 1, stale: 0 });
  });

  it('ownAttention and forestAttention include the agents themselves', () => {
    const t = tree();
    expect(ownAttention(t[0].agent, stateOf)).toEqual({ waiting: 1, stale: 0 });
    expect(ownAttention(ag('gone', null, 1, 1, { removedAt: iso(1) }), stateOf)).toEqual({ waiting: 0, stale: 0 });
    expect(forestAttention(t, stateOf)).toEqual({ waiting: 2, stale: 1 });
    expect(
      sumAttention([
        { waiting: 1, stale: 2 },
        { waiting: 3, stale: 0 },
      ]),
    ).toEqual({ waiting: 4, stale: 2 });
  });

  it('attentionChips lists non-zero counts, waiting first', () => {
    expect(attentionChips({ waiting: 3, stale: 1 })).toEqual([
      { kind: 'waiting', n: 3, label: '3 waiting' },
      { kind: 'stale', n: 1, label: '1 stale' },
    ]);
    expect(attentionChips({ waiting: 0, stale: 2 }).map((c) => c.label)).toEqual(['2 stale']);
    expect(attentionChips({ waiting: 0, stale: 0 })).toEqual([]);
  });
});

describe('flowNodeName', () => {
  it('shows only the sub id of a subagent', () => {
    expect(flowNodeName('parent/sub-a1b2c3d4', true)).toBe('sub-a1b2c3d4');
    expect(flowNodeName('claude-code-1', false)).toBe('claude-code-1');
    expect(flowNodeName('no-slash', true)).toBe('no-slash');
  });
});
