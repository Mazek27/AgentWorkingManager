import { describe, expect, it } from 'vitest';
import {
  type FlowTreeNode,
  flowNodeLayoutHeight,
  inScrollWindow,
  layoutFlow,
  nextMeasuredNode,
} from '@/lib/agents/flowLayout';

const t = (id: string, ...children: FlowTreeNode[]): FlowTreeNode => ({ id, children });
const opts = { defaultHeight: 50, rowGap: 10, nodeWidth: 100, columnGap: 40 };

function overlaps(l: ReturnType<typeof layoutFlow>) {
  const vis = l.nodes.filter((n) => n.visible);
  for (const a of vis)
    for (const b of vis)
      if (a.id < b.id && a.depth === b.depth && a.y < b.y + b.height && b.y < a.y + a.height) return [a.id, b.id];
  return null;
}
const centre = (l: ReturnType<typeof layoutFlow>, id: string) => {
  const n = l.byId.get(id);
  if (!n) throw new Error(id);
  return n.y + n.height / 2;
};

describe('layoutFlow', () => {
  it('places one root at the origin', () => {
    const l = layoutFlow([t('a')], opts);
    expect(l.byId.get('a')).toMatchObject({ x: 0, y: 0, visible: true });
    expect(l.links).toEqual([]);
  });

  it('centres a parent on its fan-out and stacks leaves', () => {
    const l = layoutFlow([t('a', t('b'), t('c'), t('d'))], opts);
    expect(l.byId.get('b')?.y).toBe(0);
    expect(l.byId.get('c')?.y).toBe(60);
    expect(l.byId.get('d')?.y).toBe(120);
    expect(l.byId.get('b')?.x).toBe(140);
    expect(centre(l, 'a')).toBe(centre(l, 'c'));
    expect(overlaps(l)).toBeNull();
  });

  it('follows a deep branch in a straight line', () => {
    const l = layoutFlow([t('a', t('b', t('c', t('d'))))], opts);
    for (const id of ['a', 'b', 'c', 'd']) expect(l.byId.get(id)?.y).toBe(0);
    expect(l.byId.get('d')?.x).toBe(420);
  });

  it('gives folded descendants the parent position and no link', () => {
    const l = layoutFlow([t('a', t('b', t('c', t('d'))), t('e'))], { ...opts, folded: new Set(['b']) });
    const b = l.byId.get('b');
    for (const id of ['c', 'd']) {
      expect(l.byId.get(id)).toMatchObject({ visible: false, x: b?.x, y: b?.y });
    }
    expect(l.links.map((k) => k.id).sort()).toEqual(['a>b', 'a>e']);
    expect(overlaps(l)).toBeNull();
  });

  it('keeps nodes apart with an open preview in the middle of a branch', () => {
    const forest = [t('a', t('b', t('b1'), t('b2')), t('c', t('c1')), t('d'))];
    const l = layoutFlow(forest, { ...opts, heightOf: (id) => (id === 'b' || id === 'c' ? 200 : 50) });
    expect(overlaps(l)).toBeNull();
    expect(centre(l, 'b')).toBeCloseTo((centre(l, 'b1') + centre(l, 'b2')) / 2, 5);
  });

  it('moves a branch down instead of hitting the node above, keeping the parent centred', () => {
    const l = layoutFlow([t('a', t('b', t('b1'), t('b2'), t('b3'), t('b4'))), t('c', t('c1'))], opts);
    expect(overlaps(l)).toBeNull();
    expect(centre(l, 'c')).toBe(centre(l, 'c1'));
    expect(l.byId.get('c')?.y).toBeGreaterThanOrEqual((l.byId.get('a')?.y ?? 0) + 50 + 10);
  });

  it('stacks several roots', () => {
    const l = layoutFlow([t('a'), t('b', t('b1')), t('c')], opts);
    expect(overlaps(l)).toBeNull();
    expect(l.byId.get('b')?.y).toBe(60);
    expect(l.byId.get('c')?.y).toBe(120);
    expect(l.height).toBe(170);
  });

  it('draws forward and reverse paths between edges', () => {
    const l = layoutFlow([t('a', t('b'))], opts);
    const [k] = l.links;
    expect(k.path).toBe('M 100 25 C 120 25, 120 25, 140 25');
    expect(k.reversePath).toBe('M 140 25 C 120 25, 120 25, 100 25');
  });
});

describe('flowNodeLayoutHeight', () => {
  const measured = { id: 'a', height: 300 };

  it('uses the measured height of the open node', () => {
    expect(flowNodeLayoutHeight('a', 88, 'a', measured)).toBe(300);
  });

  it('never goes below the base height', () => {
    expect(flowNodeLayoutHeight('a', 112, 'a', { id: 'a', height: 40 })).toBe(112);
  });

  it('keeps the base height of other nodes, a closed node and before the first measurement', () => {
    expect(flowNodeLayoutHeight('b', 88, 'a', measured)).toBe(88);
    expect(flowNodeLayoutHeight('a', 88, null, measured)).toBe(88);
    expect(flowNodeLayoutHeight('a', 88, 'a', null)).toBe(88);
    expect(flowNodeLayoutHeight('b', 88, 'b', measured)).toBe(88);
  });

  it('makes room: the node below moves down by what the open node grew', () => {
    const forest = [t('a'), t('b')];
    const closed = layoutFlow(forest, opts).byId.get('b')?.y ?? 0;
    const open = layoutFlow(forest, {
      ...opts,
      heightOf: (id) => flowNodeLayoutHeight(id, 50, 'a', { id: 'a', height: 300 }),
    });
    expect(open.byId.get('b')?.y).toBe(closed + 250);
    expect(overlaps(open)).toBeNull();
  });
});

describe('nextMeasuredNode', () => {
  const prev = { id: 'a', height: 300 };

  it('returns the same object for a change under 1px, so nothing re-renders', () => {
    expect(nextMeasuredNode(prev, 'a', 300)).toBe(prev);
    expect(nextMeasuredNode(prev, 'a', 300.5)).toBe(prev);
  });

  it('takes a change of 1px or more, and a measurement of another node', () => {
    expect(nextMeasuredNode(prev, 'a', 301)).toEqual({ id: 'a', height: 301 });
    expect(nextMeasuredNode(prev, 'b', 300)).toEqual({ id: 'b', height: 300 });
    expect(nextMeasuredNode(null, 'a', 300)).toEqual(prev);
  });
});

describe('inScrollWindow', () => {
  const win = { top: 1000, bottom: 2000 };

  it('keeps a node that touches the window and drops the others', () => {
    expect(inScrollWindow({ y: 1500, height: 88 }, win)).toBe(true);
    expect(inScrollWindow({ y: 912, height: 88 }, win)).toBe(true);
    expect(inScrollWindow({ y: 2000, height: 88 }, win)).toBe(true);
    expect(inScrollWindow({ y: 800, height: 88 }, win)).toBe(false);
    expect(inScrollWindow({ y: 2001, height: 88 }, win)).toBe(false);
  });
});
