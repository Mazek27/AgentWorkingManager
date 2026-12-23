import { describe, expect, it } from 'vitest';
import {
  ellipsize,
  FLOW_BUBBLE_LANE,
  FLOW_ZOOM_MAX,
  FLOW_ZOOM_MIN,
  type FlowHitNode,
  fitView,
  flowBounds,
  flowLevel,
  hitTest,
  panIntoView,
  refitView,
  wheelFactor,
  wrapLines,
  zoomAt,
} from './flowCanvas';

const measure = (s: string) => s.length;

describe('flowLevel', () => {
  it('switches at 70% and 42%', () => {
    expect(flowLevel(1)).toBe('detail');
    expect(flowLevel(0.7)).toBe('detail');
    expect(flowLevel(0.69)).toBe('compact');
    expect(flowLevel(0.42)).toBe('compact');
    expect(flowLevel(0.41)).toBe('overview');
  });
});

describe('zoomAt', () => {
  it('keeps the map point under the cursor in place', () => {
    const view = { k: 1, x: 40, y: 20 };
    const next = zoomAt(view, 300, 200, 1.5);
    const before = { x: (300 - view.x) / view.k, y: (200 - view.y) / view.k };
    expect(before.x * next.k + next.x).toBeCloseTo(300);
    expect(before.y * next.k + next.y).toBeCloseTo(200);
  });

  it('stops at the limits and then does not move the map', () => {
    const max = { k: FLOW_ZOOM_MAX, x: 10, y: 10 };
    expect(zoomAt(max, 300, 200, 2)).toEqual(max);
    expect(zoomAt({ k: 0.3, x: 0, y: 0 }, 0, 0, 0.1).k).toBe(FLOW_ZOOM_MIN);
  });
});

describe('wheelFactor', () => {
  it('zooms in when scrolling up, out when scrolling down, and a pinch is stronger per delta', () => {
    expect(wheelFactor(-100, false)).toBeGreaterThan(1);
    expect(wheelFactor(100, false)).toBeLessThan(1);
    expect(wheelFactor(-10, true)).toBeGreaterThan(wheelFactor(-10, false));
  });
});

describe('flowBounds and fitView', () => {
  it('has no bounds without nodes', () => {
    expect(flowBounds([])).toBeNull();
  });

  it('includes the bubble lane above the top node', () => {
    expect(
      flowBounds([
        { x: 0, y: 100, width: 50, height: 50 },
        { x: 100, y: 200, width: 50, height: 50 },
      ]),
    ).toEqual({ x: 0, y: 100 - FLOW_BUBBLE_LANE, width: 150, height: 150 + FLOW_BUBBLE_LANE });
  });

  it('never fits above 100%', () => {
    expect(fitView({ x: 0, y: 0, width: 100, height: 100 }, { width: 1000, height: 1000 }).k).toBe(1);
  });

  it('shrinks and centres a forest that does not fit', () => {
    const v = fitView({ x: 0, y: 0, width: 2000, height: 1000 }, { width: 1064, height: 600 });
    expect(v.k).toBeCloseTo(0.5);
    expect(v.x).toBeCloseTo((1064 - 1000) / 2);
    expect(v.y).toBeCloseTo((600 - 500) / 2);
  });
});

describe('panIntoView', () => {
  const size = { width: 1000, height: 600 };
  const rect = { x: 0, y: 100, width: 288, height: 112 };

  it('returns the same view when the node is on screen', () => {
    const view = { k: 1, x: 100, y: 0 };
    expect(panIntoView(view, rect, size)).toBe(view);
  });

  it('moves a node out from under the docked preview', () => {
    const view = { k: 1, x: 600, y: 0 };
    const next = panIntoView(view, rect, size, 400);
    expect(next.x + rect.width).toBe(1000 - 400 - 24);
  });

  it('moves a node above the frame down, its bubbles included', () => {
    const next = panIntoView({ k: 1, x: 100, y: -300 }, rect, size);
    expect(rect.y - FLOW_BUBBLE_LANE + next.y).toBe(24);
  });
});

describe('hitTest', () => {
  const nodes: FlowHitNode[] = [
    { id: 'project:p', kind: 'project', x: 0, y: 0, width: 100, height: 50, foldable: true },
    { id: 'a', kind: 'agent', x: 200, y: 0, width: 100, height: 50, foldable: false },
  ];
  const view = { k: 1, x: 0, y: 0 };

  it('finds a node, and nothing on empty map', () => {
    expect(hitTest(nodes, view, 250, 25)).toEqual({ kind: 'agent', id: 'a' });
    expect(hitTest(nodes, view, 50, 25)).toEqual({ kind: 'project', id: 'project:p' });
    expect(hitTest(nodes, view, 150, 200)).toBeNull();
  });

  it('prefers the fold knob over its node, and only on a foldable node', () => {
    expect(hitTest(nodes, view, 95, 25)).toEqual({ kind: 'fold', id: 'project:p' });
    expect(hitTest(nodes, view, 295, 25)).toEqual({ kind: 'agent', id: 'a' });
  });

  it('follows the view', () => {
    expect(hitTest(nodes, { k: 0.5, x: 10, y: 10 }, 10 + 125, 10 + 12)).toEqual({ kind: 'agent', id: 'a' });
  });
});

describe('text fitting', () => {
  it('leaves short text alone and cuts long text with an ellipsis', () => {
    expect(ellipsize('short', 10, measure)).toBe('short');
    expect(ellipsize('much longer text', 8, measure)).toBe('much lo…');
  });

  it('wraps on spaces', () => {
    expect(wrapLines('one two three four', 8, 3, measure)).toEqual(['one two', 'three', 'four']);
  });

  it('ends the last allowed line in an ellipsis when text is left over', () => {
    const lines = wrapLines('one two three four five six', 8, 2, measure);
    expect(lines).toHaveLength(2);
    expect(lines[0]).toBe('one two');
    expect(lines[1]?.endsWith('…')).toBe(true);
    expect(lines[1]?.length).toBeLessThanOrEqual(8);
  });

  it('has no ellipsis when the text fits the lines exactly, and no lines for no text', () => {
    expect(wrapLines('one two three', 8, 2, measure)).toEqual(['one two', 'three']);
    expect(wrapLines('', 8, 2, measure)).toEqual([]);
  });
});

describe('refitView', () => {
  const size = { width: 800, height: 600 };
  const view = { k: 1, x: 0, y: -5000 };
  const far = [{ x: 0, y: 5000, width: 100, height: 100 }];
  const near = [{ x: 0, y: 0, width: 100, height: 100 }];

  it('fits the map when a scene change takes every node out of sight', () => {
    expect(refitView(far, near, view, size)).toEqual(fitView(flowBounds(near)!, size));
  });

  it('leaves the view alone while a node shows, and after the user panned away', () => {
    expect(refitView(far, [...far, ...near], view, size)).toBeNull();
    expect(refitView(near, near, view, size)).toBeNull();
    expect(refitView(far, [], view, size)).toBeNull();
  });
});
