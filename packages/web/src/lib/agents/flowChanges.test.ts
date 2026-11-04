import { describe, expect, it } from 'vitest';
import {
  diffFlow,
  EMPTY_FLOW_TRACKER,
  FLOW_CATCHUP_GAP_MS,
  FLOW_PLAYED_LIMIT,
  FLOW_SETTLE_MS,
  type FlowAgentSnapshot,
  type FlowChange,
  type FlowSnapshot,
  type FlowTracker,
  flowHops,
  flowSnapshot,
  shouldAnimate,
  stepFlow,
} from '@/lib/agents/flowChanges';

const agent = (id: string, over: Partial<FlowAgentSnapshot> = {}): FlowAgentSnapshot => ({
  id,
  parentId: null,
  projectId: 'p',
  removedAt: null,
  staleAt: null,
  question: null,
  failedCallIds: [],
  ...over,
});
const snap = (...agents: FlowAgentSnapshot[]): FlowSnapshot => new Map(agents.map((a) => [a.id, a]));

/** root > mid > leaf, plus changes on the leaf. */
const chain = (leaf: Partial<FlowAgentSnapshot> = {}) =>
  snap(agent('root'), agent('mid', { parentId: 'root' }), agent('leaf', { parentId: 'mid', ...leaf }));

const q = (id: string, createdAt = '2026-11-04T10:00:00.000Z') => ({ id, createdAt });
const summary = (changes: FlowChange[]) => changes.map((c) => `${c.kind} ${c.agentId}`);

describe('diffFlow', () => {
  it('returns nothing for a first load', () => {
    expect(diffFlow(null, chain({ question: q('q1'), staleAt: 'x' }))).toEqual([]);
  });

  it('returns nothing for identical snapshots, in any row order', () => {
    expect(diffFlow(chain(), chain())).toEqual([]);
    const flipped = snap(agent('leaf', { parentId: 'mid' }), agent('mid', { parentId: 'root' }), agent('root'));
    expect(diffFlow(chain(), flipped)).toEqual([]);
  });

  it('does not report a change again once the baseline moved on', () => {
    const next = chain({ question: q('q1') });
    expect(diffFlow(chain(), next)).toHaveLength(1);
    expect(diffFlow(next, next)).toEqual([]);
  });

  it('reports a spawn from the parent to the child, ring on the child', () => {
    const prev = snap(agent('root'));
    const next = snap(agent('root'), agent('kid', { parentId: 'root' }));
    expect(diffFlow(prev, next)).toEqual([
      {
        key: 'spawn:kid',
        kind: 'spawn',
        agentId: 'kid',
        parentId: 'root',
        projectId: 'p',
        path: ['root', 'kid'],
        receiverId: 'kid',
      },
    ]);
  });

  it('reports a new root with nothing to travel', () => {
    const [change] = diffFlow(snap(), snap(agent('a')));
    expect(change).toMatchObject({ kind: 'spawn', parentId: null, path: ['a'], receiverId: 'a' });
  });

  it('treats a parent missing from the list as no parent, like the tree', () => {
    const [change] = diffFlow(snap(), snap(agent('a', { parentId: 'gone' })));
    expect(change).toMatchObject({ parentId: null, path: ['a'] });
  });

  it('does not call an old agent coming into the list a spawn', () => {
    const next = snap(agent('old', { removedAt: '2026-11-04T09:00:00.000Z' }), agent('st', { staleAt: 'x' }));
    expect(diffFlow(snap(), next)).toEqual([]);
  });

  it('reports a question an agent came with', () => {
    expect(summary(diffFlow(snap(), snap(agent('a', { question: q('q1') }))))).toEqual(['spawn a', 'ask a']);
  });

  it('takes the failed calls of a new agent as its baseline', () => {
    expect(summary(diffFlow(snap(), snap(agent('a', { failedCallIds: ['c1'] }))))).toEqual(['spawn a']);
  });

  it('reports a finish climbing to the root, ring on the parent', () => {
    const [change, ...rest] = diffFlow(chain(), chain({ removedAt: '2026-11-04T10:00:00.000Z' }));
    expect(rest).toEqual([]);
    expect(change).toEqual({
      key: 'finish:leaf:2026-11-04T10:00:00.000Z',
      kind: 'finish',
      agentId: 'leaf',
      parentId: 'mid',
      projectId: 'p',
      path: ['leaf', 'mid', 'root'],
      receiverId: 'mid',
    });
  });

  it('gives a finished root no receiver', () => {
    const [change] = diffFlow(snap(agent('a')), snap(agent('a', { removedAt: 't' })));
    expect(change).toMatchObject({ kind: 'finish', path: ['a'], receiverId: null });
  });

  it('reports only the finish when an agent finishes with a question closed and stale set', () => {
    const prev = chain({ question: q('q1') });
    const next = chain({ question: null, staleAt: 's', removedAt: 't', failedCallIds: ['c1'] });
    expect(summary(diffFlow(prev, next))).toEqual(['finish leaf']);
  });

  it('reports nothing more for an agent already removed', () => {
    const prev = chain({ removedAt: 't', question: q('q1') });
    const next = chain({ removedAt: 't', question: null, staleAt: 's' });
    expect(diffFlow(prev, next)).toEqual([]);
  });

  it('reports nothing for a removed agent coming back, and a new key when it finishes again', () => {
    const restored = chain({ staleAt: null });
    const removed = chain({ removedAt: 't1', staleAt: 's' });
    expect(diffFlow(removed, restored)).toEqual([]);
    expect(diffFlow(restored, chain({ removedAt: 't2' }))[0]?.key).toBe('finish:leaf:t2');
  });

  it('reports nothing for an agent missing from the next snapshot', () => {
    const prev = chain({ question: q('q1'), staleAt: 's' });
    expect(diffFlow(prev, snap(agent('root'), agent('mid', { parentId: 'root' })))).toEqual([]);
  });

  it('reports a question climbing to the root, ring on the root', () => {
    const [change] = diffFlow(chain(), chain({ question: q('q1') }));
    expect(change).toEqual({
      key: 'ask:leaf:q1',
      kind: 'ask',
      agentId: 'leaf',
      parentId: 'mid',
      projectId: 'p',
      path: ['leaf', 'mid', 'root'],
      receiverId: 'root',
    });
  });

  it('rings a root that asks on itself', () => {
    const [change] = diffFlow(snap(agent('a')), snap(agent('a', { question: q('q1') })));
    expect(change).toMatchObject({ kind: 'ask', path: ['a'], receiverId: 'a' });
  });

  it('reports an answer travelling from the root down to the agent', () => {
    const [change] = diffFlow(chain({ question: q('q1') }), chain({ question: null }));
    expect(change).toEqual({
      key: 'answer:leaf:q1',
      kind: 'answer',
      agentId: 'leaf',
      parentId: 'mid',
      projectId: 'p',
      path: ['root', 'mid', 'leaf'],
      receiverId: 'leaf',
    });
  });

  it('tells a newer question from an answered one when the newest open question changes', () => {
    const older = q('old', '2026-11-04T09:00:00.000Z');
    const newer = q('new', '2026-11-04T10:00:00.000Z');
    expect(diffFlow(chain({ question: older }), chain({ question: newer }))[0]?.key).toBe('ask:leaf:new');
    expect(diffFlow(chain({ question: newer }), chain({ question: older }))[0]?.key).toBe('answer:leaf:new');
  });

  it('asks nothing while the questions are not known, on either side', () => {
    expect(diffFlow(chain({ question: undefined }), chain({ question: q('q1') }))).toEqual([]);
    expect(diffFlow(chain({ question: q('q1') }), chain({ question: undefined }))).toEqual([]);
  });

  it('reports a new failed call on the node only', () => {
    const [change, ...rest] = diffFlow(chain({ failedCallIds: ['c1'] }), chain({ failedCallIds: ['c2', 'c1'] }));
    expect(rest).toEqual([]);
    expect(change).toMatchObject({ key: 'fail:leaf:c2', kind: 'fail', path: ['leaf'], receiverId: null });
  });

  it('reports one flash for a batch of failures', () => {
    expect(summary(diffFlow(chain(), chain({ failedCallIds: ['c3', 'c2', 'c1'] })))).toEqual(['fail leaf']);
  });

  it('does not report a failed call falling out of the trace', () => {
    expect(diffFlow(chain({ failedCallIds: ['c2', 'c1'] }), chain({ failedCallIds: ['c2'] }))).toEqual([]);
  });

  it('flashes nothing when the trace was not known before or is not known now', () => {
    expect(diffFlow(chain({ failedCallIds: undefined }), chain({ failedCallIds: ['c1'] }))).toEqual([]);
    expect(diffFlow(chain({ failedCallIds: ['c1'] }), chain({ failedCallIds: undefined }))).toEqual([]);
  });

  it('reports going stale and coming back on the node only', () => {
    const [stale] = diffFlow(chain(), chain({ staleAt: 's1' }));
    expect(stale).toMatchObject({ key: 'stale:leaf:s1', kind: 'stale', path: ['leaf'], receiverId: null });
    const [unstale] = diffFlow(chain({ staleAt: 's1' }), chain());
    expect(unstale).toMatchObject({ key: 'unstale:leaf:s1', kind: 'unstale', path: ['leaf'], receiverId: null });
  });

  it('does not report a new stale time on an agent that stays stale', () => {
    expect(diffFlow(chain({ staleAt: 's1' }), chain({ staleAt: 's2' }))).toEqual([]);
  });

  it('ends the climb on a parent cycle', () => {
    const cycle = snap(agent('a', { parentId: 'b' }), agent('b', { parentId: 'a' }));
    const next = snap(agent('a', { parentId: 'b', question: q('q1') }), agent('b', { parentId: 'a' }));
    expect(diffFlow(cycle, next)[0]?.path).toEqual(['a', 'b']);
  });

  it('keeps self-parenting from making a path', () => {
    const [change] = diffFlow(snap(), snap(agent('a', { parentId: 'a' })));
    expect(change).toMatchObject({ parentId: null, path: ['a'] });
  });
});

describe('flowSnapshot', () => {
  const row = (id: string, question: { id: string; createdAt: string } | null = null) => ({
    agent: { id, parentAgentId: 'root', projectId: 'p', removedAt: null, staleAt: null },
    question,
  });

  it('maps a row to a snapshot of the agent', () => {
    const s = flowSnapshot([row('a', q('q1'))], { questionsKnown: true });
    expect(s.get('a')).toEqual({
      id: 'a',
      parentId: 'root',
      projectId: 'p',
      removedAt: null,
      staleAt: null,
      question: q('q1'),
      failedCallIds: undefined,
    });
  });

  it('marks the questions unknown until they loaded, so their arrival asks nothing', () => {
    const before = flowSnapshot([row('a')], { questionsKnown: false });
    expect(before.get('a')?.question).toBeUndefined();
    expect(diffFlow(before, flowSnapshot([row('a', q('q1'))], { questionsKnown: true }))).toEqual([]);
  });

  it('keeps only the failed calls of a known trace', () => {
    const calls = [
      { id: 'c2', status: 'error' },
      { id: 'c1', status: 'ok' },
    ];
    const s = flowSnapshot([row('a'), row('b')], {
      questionsKnown: true,
      callsOf: (id) => (id === 'a' ? calls : undefined),
    });
    expect(s.get('a')?.failedCallIds).toEqual(['c2']);
    expect(s.get('b')?.failedCallIds).toBeUndefined();
  });
});

describe('flowHops', () => {
  it('walks a climb along the reverse of each link', () => {
    expect(flowHops({ kind: 'ask', path: ['leaf', 'mid', 'root'] })).toEqual([
      { linkId: 'mid>leaf', from: 'leaf', to: 'mid', reverse: true },
      { linkId: 'root>mid', from: 'mid', to: 'root', reverse: true },
    ]);
    expect(flowHops({ kind: 'finish', path: ['leaf', 'mid'] })[0]?.reverse).toBe(true);
  });

  it('walks a descent along each link', () => {
    expect(flowHops({ kind: 'spawn', path: ['root', 'kid'] })).toEqual([
      { linkId: 'root>kid', from: 'root', to: 'kid', reverse: false },
    ]);
    expect(flowHops({ kind: 'answer', path: ['root', 'mid', 'leaf'] }).map((h) => h.linkId)).toEqual([
      'root>mid',
      'mid>leaf',
    ]);
  });

  it('has no hops when nothing travels', () => {
    expect(flowHops({ kind: 'fail', path: ['a'] })).toEqual([]);
  });
});

describe('shouldAnimate', () => {
  const live = { firstLoad: false, hidden: false, elapsedMs: 15_000 };

  it('animates a steady, visible board', () => {
    expect(shouldAnimate(live)).toBe(true);
    expect(shouldAnimate({ ...live, sinceCatchUpMs: null })).toBe(true);
    expect(shouldAnimate({ ...live, elapsedMs: 0 })).toBe(true);
  });

  it('stays still on a first load and on a hidden document', () => {
    expect(shouldAnimate({ ...live, firstLoad: true })).toBe(false);
    expect(shouldAnimate({ ...live, hidden: true })).toBe(false);
  });

  it('stays still when the snapshots are far apart, or the clock moved back', () => {
    expect(shouldAnimate({ ...live, elapsedMs: FLOW_CATCHUP_GAP_MS })).toBe(true);
    expect(shouldAnimate({ ...live, elapsedMs: FLOW_CATCHUP_GAP_MS + 1 })).toBe(false);
    expect(shouldAnimate({ ...live, elapsedMs: -1 })).toBe(false);
    expect(shouldAnimate({ ...live, elapsedMs: Number.NaN })).toBe(false);
  });

  it('stays still while a catch-up settles', () => {
    expect(shouldAnimate({ ...live, sinceCatchUpMs: 0 })).toBe(false);
    expect(shouldAnimate({ ...live, sinceCatchUpMs: FLOW_SETTLE_MS - 1 })).toBe(false);
    expect(shouldAnimate({ ...live, sinceCatchUpMs: FLOW_SETTLE_MS })).toBe(true);
  });
});

describe('stepFlow', () => {
  const T0 = 1_000_000;
  const quiet = chain();
  const asked = chain({ question: q('q1') });

  /** A tracker past its first-load settling, with `quiet` as the baseline at `T0`. */
  const settled = (): FlowTracker => {
    const first = stepFlow(EMPTY_FLOW_TRACKER, quiet, { now: T0 - 15_000, hidden: false }).tracker;
    return stepFlow(first, quiet, { now: T0, hidden: false }).tracker;
  };

  it('plays a change on a settled board, once', () => {
    const one = stepFlow(settled(), asked, { now: T0 + 1000, hidden: false });
    expect(summary(one.changes)).toEqual(['ask leaf']);
    const two = stepFlow(one.tracker, asked, { now: T0 + 2000, hidden: false });
    expect(two.changes).toEqual([]);
  });

  it('stays still on a quiet board', () => {
    let t = settled();
    for (let i = 1; i <= 5; i++) {
      const step = stepFlow(t, quiet, { now: T0 + i * 15_000, hidden: false });
      expect(step.changes).toEqual([]);
      t = step.tracker;
    }
  });

  it('plays a spawn after minutes of silence when it keeps stepping on the tick', () => {
    let t = settled();
    for (let i = 1; i <= 20; i++) t = stepFlow(t, quiet, { now: T0 + i * 15_000, hidden: false }).tracker;
    const next = stepFlow(t, asked, { now: T0 + 21 * 15_000, hidden: false });
    expect(next.changes).toHaveLength(1);
  });

  it('plays nothing on the first load', () => {
    const step = stepFlow(EMPTY_FLOW_TRACKER, asked, { now: T0, hidden: false });
    expect(step.changes).toEqual([]);
    expect(step.tracker.snapshot).toBe(asked);
  });

  it('plays nothing for the refetch right after a load (cached data on a remount)', () => {
    const first = stepFlow(EMPTY_FLOW_TRACKER, quiet, { now: T0, hidden: false });
    const refetch = stepFlow(first.tracker, asked, { now: T0 + 300, hidden: false });
    expect(refetch.changes).toEqual([]);
    expect(stepFlow(refetch.tracker, asked, { now: T0 + 6000, hidden: false }).changes).toEqual([]);
  });

  it('plays again once the load has settled', () => {
    const first = stepFlow(EMPTY_FLOW_TRACKER, quiet, { now: T0, hidden: false });
    const later = stepFlow(first.tracker, asked, { now: T0 + FLOW_SETTLE_MS, hidden: false });
    expect(later.changes).toHaveLength(1);
  });

  it('plays nothing while hidden, moves the baseline and stays quiet after the return', () => {
    const away = stepFlow(settled(), asked, { now: T0 + 1000, hidden: true });
    expect(away.changes).toEqual([]);
    expect(away.tracker.snapshot).toBe(asked);
    const back = stepFlow(away.tracker, asked, { now: T0 + 2000, hidden: false });
    expect(back.changes).toEqual([]);
  });

  it('plays nothing for the focus refetch landing just after the tab returned', () => {
    // No step ran while hidden (frozen timers): only the visibility listener saw the return.
    const back = stepFlow(settled(), asked, { now: T0 + 1000, hidden: false, catchUpAt: T0 + 800 });
    expect(back.changes).toEqual([]);
    const changed = chain({ question: q('q1'), staleAt: 's' });
    const live = stepFlow(back.tracker, changed, {
      now: T0 + 800 + FLOW_SETTLE_MS,
      hidden: false,
      catchUpAt: T0 + 800,
    });
    expect(summary(live.changes)).toEqual(['stale leaf']);
  });

  it('settles after a hidden step without any catch-up time from the caller', () => {
    const away = stepFlow(settled(), quiet, { now: T0 + 1000, hidden: true });
    const landed = stepFlow(away.tracker, asked, { now: T0 + 1200, hidden: false });
    expect(landed.changes).toEqual([]);
  });

  it('plays nothing after a long gap (machine sleep) and for the refetch behind it', () => {
    const woke = stepFlow(settled(), quiet, { now: T0 + FLOW_CATCHUP_GAP_MS + 1, hidden: false });
    expect(woke.changes).toEqual([]);
    const landed = stepFlow(woke.tracker, asked, { now: T0 + FLOW_CATCHUP_GAP_MS + 500, hidden: false });
    expect(landed.changes).toEqual([]);
  });

  it('plays nothing for changes dropped during a catch-up when they flicker back', () => {
    const dropped = stepFlow(settled(), asked, { now: T0 + 1000, hidden: true });
    const off = stepFlow(dropped.tracker, quiet, { now: T0 + 2000, hidden: true });
    const on = stepFlow(off.tracker, asked, { now: T0 + 2000 + FLOW_SETTLE_MS, hidden: false });
    expect(on.changes).toEqual([]);
  });

  it('plays a key once when the same change flickers in and out of a refetch', () => {
    const a = stepFlow(settled(), asked, { now: T0 + 1000, hidden: false });
    expect(a.changes).toHaveLength(1);
    const b = stepFlow(a.tracker, quiet, { now: T0 + 2000, hidden: false });
    expect(summary(b.changes)).toEqual(['answer leaf']);
    const c = stepFlow(b.tracker, asked, { now: T0 + 3000, hidden: false });
    expect(c.changes).toEqual([]);
    const d = stepFlow(c.tracker, quiet, { now: T0 + 4000, hidden: false });
    expect(d.changes).toEqual([]);
  });

  it('plays a spawn once when an agent drops out of the list and comes back', () => {
    const without = snap(agent('root'));
    const withKid = snap(agent('root'), agent('kid', { parentId: 'root' }));
    let t = stepFlow(EMPTY_FLOW_TRACKER, without, { now: T0, hidden: false }).tracker;
    const one = stepFlow(t, withKid, { now: T0 + FLOW_SETTLE_MS, hidden: false });
    expect(one.changes).toHaveLength(1);
    t = stepFlow(one.tracker, without, { now: T0 + FLOW_SETTLE_MS + 1000, hidden: false }).tracker;
    expect(stepFlow(t, withKid, { now: T0 + FLOW_SETTLE_MS + 2000, hidden: false }).changes).toEqual([]);
  });

  it('remembers a limited number of played keys', () => {
    const t: FlowTracker = {
      ...settled(),
      played: Array.from({ length: FLOW_PLAYED_LIMIT }, (_, i) => `k${i}`),
    };
    const step = stepFlow(t, asked, { now: T0 + 1000, hidden: false });
    expect(step.tracker.played).toHaveLength(FLOW_PLAYED_LIMIT);
    expect(step.tracker.played[0]).toBe('k1');
    expect(step.tracker.played.at(-1)).toBe('ask:leaf:q1');
  });
});
