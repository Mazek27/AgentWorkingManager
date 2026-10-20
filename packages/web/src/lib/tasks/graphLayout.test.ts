import { MAX_DEPENDENCIES, type TaskRelationEdge } from '@awm/shared';
import { describe, expect, it } from 'vitest';
import { graphTask as task } from '@/test/graphFixtures';
import {
  assignLayers,
  blockedChainNodes,
  buildGraph,
  connectPatch,
  connectProblem,
  criticalPath,
  edgeKey,
  GRAPH_PAD,
  keyConnectStep,
  LAYER_GAP,
  layoutGraph,
  NODE_H,
  NODE_W,
  orderLayers,
  ROW_GAP,
  relationPath,
} from './graphLayout';

/** Edge crossings between consecutive layers (edges spanning more layers are ignored). */
function crossings(layers: string[][], edges: ReadonlyArray<[string, string]>): number {
  let count = 0;
  for (let li = 0; li + 1 < layers.length; li++) {
    const a = layers[li]!;
    const b = layers[li + 1]!;
    const between = edges
      .filter(([f, t]) => a.includes(f) && b.includes(t))
      .map(([f, t]) => [a.indexOf(f), b.indexOf(t)] as const);
    for (let i = 0; i < between.length; i++)
      for (let j = i + 1; j < between.length; j++) {
        const [f1, t1] = between[i]!;
        const [f2, t2] = between[j]!;
        if ((f1 - f2) * (t1 - t2) < 0) count++;
      }
  }
  return count;
}

const layerOf = (ids: string[], edges: Array<[string, string]>) => Object.fromEntries(assignLayers(ids, edges).layer);

describe('assignLayers', () => {
  it('puts a chain one layer per task, prerequisites first', () => {
    expect(
      layerOf(
        ['c', 'b', 'a'],
        [
          ['a', 'b'],
          ['b', 'c'],
        ],
      ),
    ).toEqual({ a: 0, b: 1, c: 2 });
  });

  it('layers a diamond by the longest path from a source', () => {
    // a -> b -> d, a -> c -> d, a -> d: d still sits after b and c.
    const layer = layerOf(
      ['a', 'b', 'c', 'd'],
      [
        ['a', 'b'],
        ['a', 'c'],
        ['b', 'd'],
        ['c', 'd'],
        ['a', 'd'],
      ],
    );
    expect(layer).toEqual({ a: 0, b: 1, c: 1, d: 2 });
  });

  it('layers a forest of independent trees from layer 0 each', () => {
    const layer = layerOf(
      ['a', 'b', 'x', 'y', 'z'],
      [
        ['a', 'b'],
        ['x', 'y'],
        ['y', 'z'],
      ],
    );
    expect(layer).toEqual({ a: 0, b: 1, x: 0, y: 1, z: 2 });
  });

  it('handles a long chain', () => {
    const ids = Array.from({ length: 300 }, (_, i) => `n${i}`);
    const edges = ids.slice(1).map((id, i): [string, string] => [ids[i]!, id]);
    const { layer, cyclic } = assignLayers([...ids].reverse(), edges);
    expect(layer.get('n299')).toBe(299);
    expect(cyclic.size).toBe(0);
  });

  it('terminates on a cycle: its nodes (and those behind it) go to layer 0 and are reported', () => {
    const { layer, cyclic } = assignLayers(
      ['s', 'a', 'b', 'c'],
      [
        ['s', 'a'],
        ['a', 'b'],
        ['b', 'a'],
        ['b', 'c'],
      ],
    );
    expect([...cyclic].sort()).toEqual(['a', 'b', 'c']);
    expect(Object.fromEntries(layer)).toEqual({ s: 0, a: 0, b: 0, c: 0 });
  });

  it('ignores edges to unknown ids', () => {
    expect(layerOf(['a'], [['zzz', 'a']])).toEqual({ a: 0 });
  });
});

describe('orderLayers', () => {
  it('starts from board position and keeps it without edges', () => {
    const position = new Map([
      ['a', 2],
      ['b', 0],
      ['c', 1],
    ]);
    expect(orderLayers([['a', 'b', 'c']], [], position)).toEqual([['b', 'c', 'a']]);
  });

  it('removes the crossing of a known case with the barycenter sweeps', () => {
    const layers = [
      ['a', 'b'],
      ['c', 'd'],
    ];
    const edges: Array<[string, string]> = [
      ['a', 'd'],
      ['b', 'c'],
    ];
    const position = new Map([
      ['a', 0],
      ['b', 1],
      ['c', 2],
      ['d', 3],
    ]);
    expect(crossings(layers, edges)).toBe(1);
    const ordered = orderLayers(layers, edges, position);
    expect(crossings(ordered, edges)).toBe(0);
    expect(ordered).toEqual([
      ['a', 'b'],
      ['d', 'c'],
    ]);
  });

  it('reduces crossings on a three-layer case', () => {
    const layers = [
      ['a', 'b', 'c'],
      ['d', 'e', 'f'],
      ['g', 'h'],
    ];
    const edges: Array<[string, string]> = [
      ['a', 'f'],
      ['b', 'e'],
      ['c', 'd'],
      ['d', 'h'],
      ['f', 'g'],
    ];
    const position = new Map(['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h'].map((id, i) => [id, i]));
    expect(crossings(layers, edges)).toBeGreaterThan(0);
    expect(crossings(orderLayers(layers, edges, position), edges)).toBe(0);
  });

  it('breaks barycenter ties by board position and does not mutate its input', () => {
    const layers = [['a'], ['c', 'b']];
    const position = new Map([
      ['a', 0],
      ['b', 1],
      ['c', 2],
    ]);
    const ordered = orderLayers(
      layers,
      [
        ['a', 'b'],
        ['a', 'c'],
      ],
      position,
    );
    expect(ordered[1]).toEqual(['b', 'c']);
    expect(layers[1]).toEqual(['c', 'b']);
  });
});

describe('buildGraph', () => {
  const a = task('a', { status: 'done' });
  const b = task('b', { blockedBy: ['a'] });
  const c = task('c', { blockedBy: ['b'] });
  const lone = task('lone');

  it('draws the edges between shown tasks and lists tasks without any edge separately', () => {
    const g = buildGraph([a, b, c, lone], { showDone: true });
    expect(g.nodes.map((t) => t.id)).toEqual(['a', 'b', 'c']);
    expect(g.edges).toEqual([
      ['a', 'b'],
      ['b', 'c'],
    ]);
    expect(g.unlinked.map((t) => t.id)).toEqual(['lone']);
    expect(g.hidden.size).toBe(0);
  });

  it('hide done removes done tasks and their edges, counting the hidden edges on the other end', () => {
    const g = buildGraph([a, b, c, lone], { showDone: false });
    expect(g.nodes.map((t) => t.id)).toEqual(['b', 'c']);
    expect(g.edges).toEqual([['b', 'c']]);
    expect(g.hidden.get('b')).toBe(1);
    expect(g.hidden.has('c')).toBe(false);
  });

  it('counts prerequisites outside the list and hidden dependents; a task with only hidden edges stays a node', () => {
    const x = task('x', { blockedBy: ['elsewhere1', 'elsewhere2'] });
    const y = task('y');
    const doneDependent = task('z', { status: 'done', blockedBy: ['y'] });
    const g = buildGraph([x, y, doneDependent], { showDone: false });
    expect(g.edges).toEqual([]);
    expect(g.nodes.map((t) => t.id)).toEqual(['x', 'y']);
    expect(Object.fromEntries(g.hidden)).toEqual({ x: 2, y: 1 });
    expect(g.unlinked).toEqual([]);
  });
});

describe('criticalPath', () => {
  it('picks the longest chain over a shorter branch', () => {
    const tasks = [
      task('a'),
      task('b', { blockedBy: ['a'] }),
      task('c', { blockedBy: ['b'] }),
      task('d', { blockedBy: ['a'] }),
    ];
    const edges: Array<[string, string]> = [
      ['a', 'b'],
      ['b', 'c'],
      ['a', 'd'],
    ];
    const cp = criticalPath(tasks, edges);
    expect([...cp.nodes].sort()).toEqual(['a', 'b', 'c']);
    expect([...cp.edges].sort()).toEqual([edgeKey('a', 'b'), edgeKey('b', 'c')]);
  });

  it('breaks ties by the smaller board position of the first node', () => {
    const tasks = [
      task('late', { position: 9 }),
      task('late2', { position: 10, blockedBy: ['late'] }),
      task('early', { position: 1 }),
      task('early2', { position: 11, blockedBy: ['early'] }),
    ];
    const edges: Array<[string, string]> = [
      ['late', 'late2'],
      ['early', 'early2'],
    ];
    expect([...criticalPath(tasks, edges).nodes].sort()).toEqual(['early', 'early2']);
  });

  it('counts unfinished tasks only (in_review is unfinished)', () => {
    const tasks = [
      task('a', { status: 'done' }),
      task('b', { status: 'done', blockedBy: ['a'] }),
      task('c', { blockedBy: ['b'] }),
      task('r', { status: 'in_review' }),
      task('s', { blockedBy: ['r'] }),
    ];
    const edges: Array<[string, string]> = [
      ['a', 'b'],
      ['b', 'c'],
      ['r', 's'],
    ];
    expect([...criticalPath(tasks, edges).nodes].sort()).toEqual(['r', 's']);
  });

  it('is empty without a chain of two unfinished tasks, and skips cycles', () => {
    expect(criticalPath([task('a'), task('b')], []).nodes.size).toBe(0);
    const cyc = criticalPath(
      [task('a'), task('b')],
      [
        ['a', 'b'],
        ['b', 'a'],
      ],
    );
    expect(cyc.nodes.size).toBe(0);
    expect(cyc.edges.size).toBe(0);
  });
});

describe('layoutGraph', () => {
  it('places nodes on the fixed grid and sizes the drawing to them', () => {
    const tasks = [task('a'), task('b', { blockedBy: ['a'] }), task('c', { blockedBy: ['a'] }), task('lone')];
    const g = layoutGraph(tasks, { showDone: false });
    const at = Object.fromEntries(g.nodes.map((n) => [n.id, n]));
    expect(at.a).toMatchObject({ layer: 0, order: 0, x: GRAPH_PAD, y: GRAPH_PAD });
    expect(at.b).toMatchObject({ layer: 1, order: 0, x: GRAPH_PAD + NODE_W + LAYER_GAP, y: GRAPH_PAD });
    expect(at.c).toMatchObject({ layer: 1, order: 1, y: GRAPH_PAD + NODE_H + ROW_GAP });
    expect(g.width).toBe(2 * GRAPH_PAD + 2 * NODE_W + LAYER_GAP);
    expect(g.height).toBe(2 * GRAPH_PAD + 2 * NODE_H + ROW_GAP);
    expect(g.unlinked.map((t) => t.id)).toEqual(['lone']);
  });

  it('uses the design geometry: 200x84 cards, columns 270px apart, rows 104px apart', () => {
    expect({ NODE_W, NODE_H, LAYER_GAP, ROW_GAP }).toEqual({ NODE_W: 200, NODE_H: 84, LAYER_GAP: 70, ROW_GAP: 20 });
    const g = layoutGraph(
      [task('a'), task('b', { blockedBy: ['a'] }), task('c', { blockedBy: ['b'] }), task('d', { blockedBy: ['c'] })],
      { showDone: false },
    );
    expect(g.nodes.map((n) => n.x - GRAPH_PAD)).toEqual([0, 270, 540, 810]);
    const fan = layoutGraph([task('a'), task('b', { blockedBy: ['a'] }), task('c', { blockedBy: ['a'] })], {
      showDone: false,
    });
    expect(fan.nodes.filter((n) => n.layer === 1).map((n) => n.y - GRAPH_PAD)).toEqual([0, 104]);
  });

  it('counts the dependents of a node (blocks): its shown dependents only', () => {
    const tasks = [
      task('a'),
      task('b', { blockedBy: ['a'] }),
      task('c', { blockedBy: ['a', 'b'] }),
      task('d', { status: 'done', blockedBy: ['a'] }),
    ];
    expect(Object.fromEntries(layoutGraph(tasks, { showDone: false }).nodes.map((n) => [n.id, n.blocks]))).toEqual({
      a: 2,
      b: 1,
      c: 0,
    });
    expect(Object.fromEntries(layoutGraph(tasks, { showDone: true }).nodes.map((n) => [n.id, n.blocks]))).toEqual({
      a: 3,
      b: 1,
      c: 0,
      d: 0,
    });
  });

  it('marks the blocked chain: every edge downstream of a blocked task (design: 262 blocked -> 290 -> 288)', () => {
    const tasks = [
      task('262', { status: 'blocked' }),
      task('290', { blockedBy: ['262'] }),
      task('288', { blockedBy: ['290'] }),
      task('ok'),
      task('side', { blockedBy: ['ok'] }),
      task('also', { blockedBy: ['ok', '290'] }),
    ];
    const g = layoutGraph(tasks, { showDone: false });
    const red = g.edges
      .filter((e) => e.blockedChain)
      .map((e) => `${e.from}->${e.to}`)
      .sort();
    expect(red).toEqual(['262->290', '290->288', '290->also']);
    expect(g.edges.find((e) => e.from === 'ok' && e.to === 'also')!.blockedChain).toBe(false);
  });

  it('has no blocked chain without a blocked task, and an edge into a blocked task is not part of it', () => {
    const g = layoutGraph(
      [task('a'), task('b', { status: 'blocked', blockedBy: ['a'] }), task('c', { blockedBy: ['b'] })],
      { showDone: false },
    );
    expect(Object.fromEntries(g.edges.map((e) => [`${e.from}->${e.to}`, e.blockedChain]))).toEqual({
      'a->b': false,
      'b->c': true,
    });
    expect(
      layoutGraph([task('a'), task('b', { blockedBy: ['a'] })], { showDone: false }).edges.some((e) => e.blockedChain),
    ).toBe(false);
  });

  it('terminates on a cycle behind a blocked task (blockedChainNodes)', () => {
    const tasks = [
      task('x', { status: 'blocked' }),
      task('a', { blockedBy: ['x', 'b'] }),
      task('b', { blockedBy: ['a'] }),
      task('c', { blockedBy: ['b'] }),
      task('free'),
    ];
    const edges: Array<[string, string]> = [
      ['x', 'a'],
      ['b', 'a'],
      ['a', 'b'],
      ['b', 'c'],
    ];
    expect([...blockedChainNodes(tasks, edges)].sort()).toEqual(['a', 'b', 'c', 'x']);
    const g = layoutGraph(tasks, { showDone: false });
    expect(g.edges.every((e) => e.blockedChain)).toBe(true);
  });

  it('draws edges from the right side of the prerequisite to the left side of the dependent', () => {
    const g = layoutGraph([task('a'), task('b', { blockedBy: ['a'] })], { showDone: false });
    const sx = GRAPH_PAD + NODE_W;
    const tx = GRAPH_PAD + NODE_W + LAYER_GAP;
    const y = GRAPH_PAD + NODE_H / 2;
    const dx = Math.max(40, LAYER_GAP / 2);
    expect(g.edges).toEqual([
      {
        from: 'a',
        to: 'b',
        critical: true,
        blockedChain: false,
        broken: false,
        path: `M ${sx} ${y} C ${sx + dx} ${y}, ${tx - dx} ${y}, ${tx} ${y}`,
      },
    ]);
    expect(g.nodes.every((n) => n.critical)).toBe(true);
  });

  it('marks the critical chain and carries the hidden-edge counts', () => {
    const tasks = [
      task('d0', { status: 'done' }),
      task('a', { blockedBy: ['d0'] }),
      task('b', { blockedBy: ['a'] }),
      task('c', { blockedBy: ['b'] }),
      task('x', { blockedBy: ['a'] }),
    ];
    const g = layoutGraph(tasks, { showDone: false });
    expect(
      g.nodes
        .filter((n) => n.critical)
        .map((n) => n.id)
        .sort(),
    ).toEqual(['a', 'b', 'c']);
    expect(g.edges.find((e) => e.to === 'x')!.critical).toBe(false);
    expect(g.nodes.find((n) => n.id === 'a')!.hiddenEdges).toBe(1);
  });

  it('is empty (0 x 0) without linked tasks', () => {
    expect(layoutGraph([task('a')], { showDone: true })).toMatchObject({ nodes: [], edges: [], width: 0, height: 0 });
  });

  it('does not hang on a cycle: unplaced nodes sit in layer 0 and their edges are broken', () => {
    const g = layoutGraph(
      [task('a', { blockedBy: ['b'] }), task('b', { blockedBy: ['a'] }), task('c', { blockedBy: ['b'] })],
      { showDone: false },
    );
    expect(g.nodes.every((n) => n.layer === 0)).toBe(true);
    expect(g.edges).toHaveLength(3);
    expect(g.edges.every((e) => e.broken)).toBe(true);
    expect(g.nodes.some((n) => n.critical)).toBe(false);
  });
});

describe('connectProblem', () => {
  const a = task('a');
  const b = task('b', { blockedBy: ['a'] });
  const c = task('c', { blockedBy: ['b'] });
  const tasks = [a, b, c];

  it('is null when the new edge is fine', () => {
    expect(connectProblem('a', 'c', tasks)).toBeNull();
  });

  it('rejects the same task, an existing edge and unknown tasks', () => {
    expect(connectProblem('a', 'a', tasks)).toBe('A task cannot wait for itself.');
    expect(connectProblem('a', 'b', tasks)).toBe('#b already waits for #a.');
    expect(connectProblem('a', 'nope', tasks)).toBe('That task is not in this view any more.');
  });

  it(`rejects a task that already waits for ${MAX_DEPENDENCIES} tasks`, () => {
    const full = task('full', { blockedBy: Array.from({ length: MAX_DEPENDENCIES }, (_, i) => `d${i}`) });
    expect(connectProblem('a', 'full', [a, full])).toBe(
      `#full already waits for ${MAX_DEPENDENCIES} tasks (the maximum).`,
    );
  });

  it('rejects an edge that would close a cycle (direct or indirect)', () => {
    expect(connectProblem('b', 'a', tasks)).toBe('#b already waits for #a, so this would close a cycle.');
    expect(connectProblem('c', 'a', tasks)).toBe('#c already waits for #a, so this would close a cycle.');
  });

  it('terminates on an existing cycle', () => {
    const loop = [task('p', { blockedBy: ['q'] }), task('q', { blockedBy: ['p'] }), task('r')];
    expect(connectProblem('p', 'r', loop)).toBeNull();
  });

  it('works between two tasks without any dependency (unlinked)', () => {
    expect(connectProblem('u1', 'u2', [task('u1'), task('u2')])).toBeNull();
  });
});

describe('connectPatch', () => {
  it('appends the prerequisite to the dependent: "to" waits for "from"', () => {
    const tasks = [task('a'), task('b', { blockedBy: ['x'] })];
    expect(connectPatch('a', 'b', tasks)).toEqual({ ok: true, id: 'b', blockedBy: ['x', 'a'] });
  });

  it('builds on the current blockedBy, not on an earlier snapshot', () => {
    const atDrop = [task('a'), task('b', { blockedBy: [] }), task('c')];
    const now = [atDrop[0]!, { ...atDrop[1]!, blockedBy: ['c'] }, atDrop[2]!];
    expect(connectPatch('a', 'b', now)).toEqual({ ok: true, id: 'b', blockedBy: ['c', 'a'] });
  });

  it('re-checks on the current data (edge added meanwhile, task gone, cycle closed meanwhile)', () => {
    expect(connectPatch('a', 'b', [task('a'), task('b', { blockedBy: ['a'] })])).toEqual({
      ok: false,
      problem: '#b already waits for #a.',
    });
    expect(connectPatch('a', 'b', [task('a')])).toEqual({
      ok: false,
      problem: 'That task is not in this view any more.',
    });
    expect(connectPatch('a', 'b', [task('a', { blockedBy: ['b'] }), task('b')])).toEqual({
      ok: false,
      problem: '#a already waits for #b, so this would close a cycle.',
    });
  });
});

describe('keyConnectStep', () => {
  it('picks the prerequisite first, then proposes the edge to the next task', () => {
    const first = keyConnectStep(null, 'a');
    expect(first).toEqual({ next: { from: 'a' } });
    expect(keyConnectStep(first.next, 'b')).toEqual({ next: null, edge: { from: 'a', to: 'b' } });
  });

  it('cancels when the picked task is picked again', () => {
    expect(keyConnectStep({ from: 'a' }, 'a')).toEqual({ next: null });
  });
});

describe('layoutGraph relations', () => {
  const rel = (
    taskId: string,
    relatedTaskId: string,
    kind: TaskRelationEdge['kind'] = 'relates',
  ): TaskRelationEdge => ({
    taskId,
    relatedTaskId,
    kind,
    createdAt: '2026-10-09T00:00:00.000Z',
  });
  const tasks = [task('a'), task('b', { blockedBy: ['a'] }), task('c', { blockedBy: ['b'] }), task('x'), task('y')];

  it('leaves layers, dependency edges and the critical path unchanged', () => {
    const plain = layoutGraph(tasks, { showDone: false });
    const withRel = layoutGraph(tasks, { showDone: false, relations: [rel('a', 'c'), rel('c', 'x', 'duplicates')] });
    const strip = (l: typeof plain) => ({
      layers: l.nodes.filter((n) => ['a', 'b', 'c'].includes(n.id)).map((n) => [n.id, n.layer, n.critical]),
      edges: l.edges,
    });
    expect(strip(withRel)).toEqual(strip(plain));
    expect(withRel.relationEdges.map((r) => [r.from, r.to, r.kind])).toEqual([
      ['a', 'c', 'relates'],
      ['c', 'x', 'duplicates'],
    ]);
  });

  it('makes a relation-only task a node in layer 0 instead of an unlinked row', () => {
    const l = layoutGraph(tasks, { showDone: false, relations: [rel('x', 'a')] });
    expect(l.nodes.find((n) => n.id === 'x')?.layer).toBe(0);
    expect(l.unlinked.map((t) => t.id)).toEqual(['y']);
    expect(layoutGraph(tasks, { showDone: false }).unlinked.map((t) => t.id)).toEqual(['x', 'y']);
  });

  it('does not draw a relation to a hidden task nor count it as a hidden edge', () => {
    const list = [task('a'), task('d', { status: 'done' }), task('b', { blockedBy: ['a'] })];
    const g = buildGraph(list, { showDone: false, relations: [rel('a', 'd')] });
    expect(g.hidden.size).toBe(0);
    const l = layoutGraph(list, { showDone: false, relations: [rel('a', 'd')] });
    expect(l.relationEdges).toEqual([]);
    expect(l.nodes.find((n) => n.id === 'a')?.hiddenEdges).toBe(0);
  });

  it('uses an arc inside one layer and a curve between layers', () => {
    const rx = 12 + NODE_W + LAYER_GAP;
    const dx = Math.max(40, LAYER_GAP / 2);
    const cross = relationPath({ x: 12, y: 12 }, { x: rx, y: 12 });
    expect(cross).toBe(
      `M ${12 + NODE_W} ${12 + NODE_H / 2} C ${12 + NODE_W + dx} ${12 + NODE_H / 2}, ${rx - dx} ${12 + NODE_H / 2}, ${rx} ${12 + NODE_H / 2}`,
    );
    expect(relationPath({ x: rx, y: 12 }, { x: 12, y: 12 })).toBe(cross);
    const x = 12 + NODE_W;
    const arc = relationPath({ x: 12, y: 100 }, { x: 12, y: 12 });
    expect(arc).toBe(
      `M ${x} ${12 + NODE_H / 2} C ${x + 40} ${12 + NODE_H / 2}, ${x + 40} ${100 + NODE_H / 2}, ${x} ${100 + NODE_H / 2}`,
    );
    const l = layoutGraph(tasks, { showDone: false, relations: [rel('x', 'a'), rel('a', 'c')] });
    expect(l.relationEdges[0]!.path).toMatch(new RegExp(`C ${GRAPH_PAD + NODE_W + 40} `));
    expect(l.relationEdges[1]!.path).not.toBe(l.relationEdges[0]!.path);
  });

  it('staggers the bulge of same-layer arcs so they do not overlap', () => {
    const x = 12 + NODE_W;
    const staggered = relationPath({ x: 12, y: 100 }, { x: 12, y: 12 }, 52);
    expect(staggered).toContain(`C ${x + 52} `);
    expect(staggered).not.toBe(relationPath({ x: 12, y: 100 }, { x: 12, y: 12 }));
  });
});
