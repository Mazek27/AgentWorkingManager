import type { TraceNode } from '@awm/shared';
import { describe, expect, it } from 'vitest';
import {
  axisTicks,
  barRect,
  flattenNodes,
  foldedSummary,
  hasOpenNode,
  MIN_BAR_PCT,
  nodeDurationMs,
  percentAt,
  slowestStepId,
  traceDomain,
} from './trace';

const T0 = Date.parse('2026-01-01T00:00:00.000Z');
const at = (min: number) => new Date(T0 + min * 60_000).toISOString();
const node = (id: string, startMin: number, endMin: number | null, over: Partial<TraceNode> = {}): TraceNode => ({
  id,
  kind: 'step',
  title: id,
  status: endMin === null ? 'in_progress' : 'done',
  taskKey: null,
  agentName: null,
  start: at(startMin),
  end: endMin === null ? null : at(endMin),
  effort: null,
  children: [],
  ...over,
});
const eff = (out: number, cost: number | null) => ({
  seconds: 1,
  inputTokens: 10,
  outputTokens: out,
  cacheReadTokens: 5,
  model: null,
  costUsd: cost,
});

describe('traceDomain / barRect', () => {
  it('spans the earliest start to the latest end, open nodes to now', () => {
    const nodes = [node('a', 0, 10), node('b', 10, null)];
    expect(traceDomain(nodes, T0 + 30 * 60_000)).toEqual({ start: T0, end: T0 + 30 * 60_000 });
    expect(traceDomain([], T0)).toBeNull();
  });

  it('gives a zero span one second', () => {
    expect(traceDomain([node('a', 5, 5)], T0)).toEqual({ start: T0 + 5 * 60_000, end: T0 + 5 * 60_000 + 1000 });
  });

  it('draws bars proportional to the duration', () => {
    const nodes = [node('a', 0, 10), node('b', 10, 40)];
    const domain = traceDomain(nodes, T0)!;
    expect(barRect(nodes[0]!, domain, T0)).toEqual({ left: 0, width: 25 });
    const b = barRect(nodes[1]!, domain, T0);
    expect(b.left).toBeCloseTo(25);
    expect(b.width).toBeCloseTo(75);
  });

  it('keeps a tiny bar visible and inside the axis; an open bar grows with now', () => {
    const nodes = [node('a', 0, 100), node('tiny', 100, 100), node('open', 50, null)];
    const domain = traceDomain(nodes, T0 + 100 * 60_000)!;
    const tiny = barRect(nodes[1]!, domain, T0 + 100 * 60_000);
    expect(tiny.width).toBe(MIN_BAR_PCT);
    expect(tiny.left + tiny.width).toBeLessThanOrEqual(100);
    expect(barRect(nodes[2]!, domain, T0 + 100 * 60_000).width).toBeCloseTo(50);
    expect(nodeDurationMs(nodes[2]!, T0 + 70 * 60_000)).toBe(20 * 60_000);
  });
});

describe('axisTicks / percentAt', () => {
  it('has count + 1 even ticks', () => {
    const t = axisTicks({ start: 0, end: 400 }, 4);
    expect(t.map((x) => x.pct)).toEqual([0, 25, 50, 75, 100]);
    expect(t.map((x) => x.offsetMs)).toEqual([0, 100, 200, 300, 400]);
  });
  it('clamps an instant to the axis', () => {
    expect(percentAt(150, { start: 100, end: 200 })).toBe(50);
    expect(percentAt(0, { start: 100, end: 200 })).toBe(0);
    expect(percentAt(999, { start: 100, end: 200 })).toBe(100);
  });
});

describe('slowestStepId', () => {
  it('picks the longest step, nested steps included, the earliest on a tie', () => {
    const nested = node('p', 0, 5, { children: [node('c', 1, 20)] });
    expect(slowestStepId([nested, node('x', 30, 40)], T0)).toBe('c');
    expect(slowestStepId([node('a', 0, 10), node('b', 20, 30)], T0)).toBe('a');
  });
  it('counts an open step up to now, ignores child task rows, and needs two steps', () => {
    expect(slowestStepId([node('a', 0, 10), node('b', 20, null)], T0 + 60 * 60_000)).toBe('b');
    expect(slowestStepId([node('a', 0, 10), node('t', 0, 99, { kind: 'task' })], T0)).toBeNull();
    expect(slowestStepId([node('a', 0, 10)], T0)).toBeNull();
  });
});

describe('foldedSummary', () => {
  it('sums the children of all levels and counts the open ones', () => {
    const tree = node('p', 0, 30, {
      children: [
        node('a', 1, 2, { effort: eff(100, 0.1), children: [node('aa', 1, 2, { effort: eff(50, 0.05) })] }),
        node('b', 3, null, { effort: eff(1, null) }),
      ],
    });
    expect(foldedSummary(tree)).toEqual({
      count: 3,
      open: 1,
      inputTokens: 30,
      outputTokens: 151,
      cacheReadTokens: 15,
      costUsd: 0.15,
    });
    expect(flattenNodes([tree]).map((n) => n.id)).toEqual(['p', 'a', 'aa', 'b']);
    expect(hasOpenNode([tree])).toBe(true);
  });
  it('is null without children; cost null when none is priced', () => {
    expect(foldedSummary(node('a', 0, 1))).toBeNull();
    expect(
      foldedSummary(node('p', 0, 9, { children: [node('c', 1, 2, { effort: eff(1, null) })] }))?.costUsd,
    ).toBeNull();
  });
});
