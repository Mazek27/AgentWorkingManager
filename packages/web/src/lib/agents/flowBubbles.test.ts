import { describe, expect, it } from 'vitest';
import {
  type FlowBubble,
  type FlowBubbleSource,
  flowBubbleGone,
  flowBubbleLook,
  layoutBubbles,
  newBubbleTracker,
  runningBubbles,
  stepBubbles,
} from './flowBubbles';

const T = Date.parse('2026-11-06T12:00:00.000Z');
const iso = (ms: number) => new Date(ms).toISOString();
const running = (id: string, at = T) => ({ toolUseId: id, tool: 'Bash', summary: 'pnpm test', at: iso(at) });
const finished = (id: string, status: 'ok' | 'error' = 'ok', ms: number | null = 100) => ({
  id: `c-${id}`,
  toolUseId: id,
  tool: 'Bash',
  summary: 'pnpm test',
  status,
  at: iso(T),
  ms,
});
const src = (over: Partial<FlowBubbleSource> = {}) =>
  new Map<string, FlowBubbleSource>([['a', { running: [], calls: [], ...over }]]);
const bubbleOf = (over: Partial<FlowBubble> = {}): FlowBubble => ({
  id: 'u1',
  tool: 'Bash',
  summary: 'pnpm test',
  startedAt: T,
  seenAt: T,
  end: null,
  endedAt: null,
  ...over,
});

describe('stepBubbles', () => {
  it('shows a running call and keeps the same bubble while it runs', () => {
    const one = stepBubbles(newBubbleTracker(), src({ running: [running('u1')] }), T);
    expect(one.byAgent.get('a')?.[0]).toMatchObject({ id: 'u1', end: null, startedAt: T, seenAt: T });
    const two = stepBubbles(one, src({ running: [running('u1')] }), T + 5000);
    expect(two.byAgent.get('a')?.[0]?.seenAt).toBe(T);
  });

  it('ends with the result of the finished call that carries its id', () => {
    const a = stepBubbles(newBubbleTracker(), src({ running: [running('ok'), running('bad')] }), T);
    const b = stepBubbles(a, src({ calls: [finished('ok'), finished('bad', 'error')] }), T + 900);
    expect(b.byAgent.get('a')?.map((x) => [x.id, x.end, x.endedAt])).toEqual([
      ['ok', 'ok', T + 900],
      ['bad', 'error', T + 900],
    ]);
  });

  it('has an unknown result when a call leaves the list with no finished record', () => {
    const a = stepBubbles(newBubbleTracker(), src({ running: [running('u1')] }), T);
    expect(stepBubbles(a, src(), T + 1).byAgent.get('a')?.[0]?.end).toBe('unknown');
  });

  it('does not change an ended bubble on the next step, and drops it once it has played out', () => {
    const a = stepBubbles(newBubbleTracker(), src({ running: [running('u1')] }), T);
    const b = stepBubbles(a, src({ calls: [finished('u1')] }), T + 100);
    const c = stepBubbles(b, src({ calls: [finished('u1')] }), T + 200);
    expect(c.byAgent.get('a')?.[0]?.endedAt).toBe(T + 100);
    expect(stepBubbles(c, src({ calls: [finished('u1')] }), T + 100 + 1200).byAgent.has('a')).toBe(false);
  });

  it('never turns the history of an agent seen for the first time into bubbles', () => {
    expect(stepBubbles(newBubbleTracker(), src({ calls: [finished('old')] }), T).byAgent.has('a')).toBe(false);
  });

  it('gives a call that started and ended between two fetches its moment, once', () => {
    const a = stepBubbles(newBubbleTracker(), src(), T);
    const b = stepBubbles(a, src({ calls: [finished('fast')] }), T + 50);
    expect(b.byAgent.get('a')?.[0]).toMatchObject({ id: 'fast', end: 'ok', endedAt: T + 50 });
    const gone = stepBubbles(b, src({ calls: [finished('fast')] }), T + 5000);
    expect(gone.byAgent.has('a')).toBe(false);
  });

  it('ignores a finished call without an id (an older plugin)', () => {
    const a = stepBubbles(newBubbleTracker(), src(), T);
    const b = stepBubbles(a, src({ calls: [{ ...finished('x'), toolUseId: null }] }), T + 1);
    expect(b.byAgent.has('a')).toBe(false);
  });

  it('drops the bubbles of an agent that is no longer a source', () => {
    const a = stepBubbles(newBubbleTracker(), src({ running: [running('u1')] }), T);
    expect(stepBubbles(a, new Map(), T + 1).byAgent.size).toBe(0);
  });
});

describe('flowBubbleLook', () => {
  it('rises in, then cycles the dots in steps of 350 ms', () => {
    const entering = flowBubbleLook(bubbleOf(), T + 40, false);
    expect(entering.alpha).toBeLessThan(1);
    expect(entering.rise).toBeLessThan(0);
    expect(flowBubbleLook(bubbleOf(), T + 200, false)).toMatchObject({
      phase: 'running',
      alpha: 1,
      rise: 0,
      dots: '.',
    });
    expect(flowBubbleLook(bubbleOf(), T + 360, false).dots).toBe('..');
    expect(flowBubbleLook(bubbleOf(), T + 710, false).dots).toBe('...');
    expect(flowBubbleLook(bubbleOf(), T + 1060, false).dots).toBe('.');
  });

  it('adds the elapsed time from 10 s, by the start and not by when it was seen', () => {
    expect(flowBubbleLook(bubbleOf(), T + 9999, false).elapsed).toBeNull();
    expect(flowBubbleLook(bubbleOf(), T + 12_000, false).elapsed).toBe('12s');
    expect(flowBubbleLook(bubbleOf(), T + 180_000, false).elapsed).toBe('3m');
    expect(flowBubbleLook(bubbleOf(), T + 7_200_000, false).elapsed).toBe('2h');
    expect(flowBubbleLook(bubbleOf({ seenAt: T + 20_000 }), T + 20_000, false).elapsed).toBe('20s');
  });

  it('holds a tick for 700 ms and a failure for 4 s, then fades over 500 ms', () => {
    const ok = bubbleOf({ end: 'ok', endedAt: T });
    expect(flowBubbleLook(ok, T + 600, false)).toMatchObject({ phase: 'ok', alpha: 1, dots: '' });
    expect(flowBubbleLook(ok, T + 950, false).alpha).toBeCloseTo(0.5);
    expect(flowBubbleGone(ok, T + 1199)).toBe(false);
    expect(flowBubbleGone(ok, T + 1200)).toBe(true);

    const bad = bubbleOf({ end: 'error', endedAt: T });
    expect(flowBubbleLook(bad, T + 3900, false)).toMatchObject({ phase: 'error', alpha: 1 });
    expect(flowBubbleGone(bad, T + 4499)).toBe(false);
    expect(flowBubbleGone(bad, T + 4500)).toBe(true);
  });

  it('starts fading an unknown result at once', () => {
    const lost = bubbleOf({ end: 'unknown', endedAt: T });
    expect(flowBubbleLook(lost, T + 250, false)).toMatchObject({ phase: 'unknown' });
    expect(flowBubbleLook(lost, T + 250, false).alpha).toBeCloseTo(0.5);
  });

  it('has still dots, no rise and no fade with reduced motion, on the same timing', () => {
    expect(flowBubbleLook(bubbleOf(), T + 10, true)).toMatchObject({ alpha: 1, rise: 0, dots: '…' });
    expect(flowBubbleLook(bubbleOf(), T + 500, true).dots).toBe('…');
    const ok = bubbleOf({ end: 'ok', endedAt: T });
    expect(flowBubbleLook(ok, T + 1000, true)).toMatchObject({ alpha: 1, rise: 0 });
    expect(flowBubbleLook(ok, T + 1200, true).alpha).toBe(0);
  });
});

describe('layoutBubbles', () => {
  const b = (id: string, end: FlowBubble['end'] = null) => bubbleOf({ id, end });
  const width = () => 100;

  it('places what fits in order', () => {
    const out = layoutBubbles([b('1'), b('2')], width, 288, 6, 30);
    expect(out.shown.map((s) => [s.bubble.id, s.x])).toEqual([
      ['1', 0],
      ['2', 106],
    ]);
    expect(out.overflow).toBe(0);
  });

  it('counts running calls that do not fit, and not ended ones', () => {
    const out = layoutBubbles([b('1'), b('2'), b('3'), b('4', 'ok'), b('5')], width, 288, 6, 30);
    expect(out.shown.map((s) => s.bubble.id)).toEqual(['1', '2']);
    expect(out.overflow).toBe(2);
    expect(out.overflowX).toBe(212);
  });

  it('shows a first bubble even when it alone is too wide', () => {
    expect(layoutBubbles([b('1')], () => 400, 288, 6, 30).shown[0]?.width).toBe(288);
    // With more calls the `+N` chip still fits beside it.
    const two = layoutBubbles([b('1'), b('2')], () => 400, 288, 6, 30);
    expect([two.shown[0]?.width, two.overflowX + 30]).toEqual([252, 288]);
  });

  it('keeps the order once something has overflowed', () => {
    const out = layoutBubbles([b('1'), b('2')], (x) => (x.id === '1' ? 270 : 10), 288, 6, 30);
    expect(out.shown.map((s) => s.bubble.id)).toEqual(['1']);
    expect(out.overflow).toBe(1);
  });
});

describe('runningBubbles', () => {
  it('counts only the running ones', () => {
    expect(runningBubbles([bubbleOf(), bubbleOf({ end: 'ok', endedAt: T })])).toBe(1);
  });
});
