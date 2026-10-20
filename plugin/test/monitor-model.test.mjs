import { describe, expect, it } from 'vitest';
import * as F from '../hooks/monitor/lib/format.ts';
import * as M from '../hooks/monitor/lib/model.ts';

describe('agents', () => {
  const spawn = (m, id, now = 1) => M.agentPending(m, id, { type: 'implementer', description: 'd' }, now);
  it('pending -> started re-keys and runs; input untouched', () => {
    const m0 = {};
    const m1 = spawn(m0, 'tu1');
    expect(m0).toEqual({});
    expect(m1.tu1.status).toBe('pending');
    const m2 = M.agentStarted(m1, 'tu1', 'ag1', 5);
    expect(Object.keys(m2)).toEqual(['ag1']);
    expect(m2.ag1).toMatchObject({ id: 'ag1', status: 'running', type: 'implementer' });
    expect(m1.tu1.status).toBe('pending');
    expect(M.agentStarted(m2, 'nope', 'x', 6)).toBe(m2);
  });
  it('deny drops pending', () => {
    const m = M.agentDenied(spawn({}, 'tu1'), 'tu1');
    expect(m).toEqual({});
    expect(M.agentDenied(m, 'tu1')).toBe(m);
  });
  it('reconcile updates, adds unknown, sets endedAt', () => {
    let m = M.agentStarted(spawn({}, 'tu1'), 'tu1', 'a1', 1);
    m = M.reconcileAgents(
      m,
      [
        { id: 'a1', status: 'completed' },
        { id: 'a2', type: 'x', description: 'new', status: 'idle' },
        { id: 'a3', status: 'failed' },
      ],
      100,
    );
    expect(m.a1).toMatchObject({ status: 'completed', endedAt: 100 });
    expect(m.a2).toMatchObject({ status: 'idle', type: 'x' });
    expect(m.a2.endedAt).toBeUndefined();
    expect(m.a3.endedAt).toBe(100);
    expect(M.reconcileAgents(m, [{ id: 'a1', status: 'completed' }], 999).a1.endedAt).toBe(100);
  });
  it('reconcile keeps newest 20 finished', () => {
    let m = {};
    for (let i = 0; i < 30; i++) m = M.reconcileAgents(m, [{ id: `f${i}`, status: 'completed' }], i + 1);
    m = M.reconcileAgents(m, [{ id: 'live', status: 'running' }], 50);
    expect(Object.values(m).filter((a) => a.status === 'completed')).toHaveLength(20);
    expect(m.f29).toBeDefined();
    expect(m.f0).toBeUndefined();
    expect(m.live).toBeDefined();
  });
  it('counts and sorting', () => {
    const m = M.reconcileAgents(
      spawn({}, 'p'),
      [
        { id: 'r', status: 'running' },
        { id: 'w', status: 'waiting' },
        { id: 'i', status: 'idle' },
        { id: 'c', status: 'completed' },
        { id: 'f', status: 'failed' },
        { id: 'k', status: 'killed' },
      ],
      10,
    );
    expect(M.agentCounts(m)).toEqual({ running: 3, idle: 1, done: 1, failed: 2 });
    expect(M.agentCounts({})).toEqual({ running: 0, idle: 0, done: 0, failed: 0 });
    const order = M.sortedAgents(m).map((a) => a.status);
    expect(order[3]).toBe('idle');
    expect(order.slice(4).every((s) => ['completed', 'failed', 'killed'].includes(s))).toBe(true);
  });
  it('finished sorted by endedAt desc', () => {
    let m = M.reconcileAgents({}, [{ id: 'a', status: 'completed' }], 1);
    m = M.reconcileAgents(m, [{ id: 'b', status: 'completed' }], 2);
    expect(M.sortedAgents(m).map((a) => a.id)).toEqual(['b', 'a']);
  });
});

describe('session', () => {
  it('turn lifecycle and totals', () => {
    let s = M.emptySession();
    s = M.turnStarted(s, 't1', 10);
    expect(s).toMatchObject({ turnId: 't1', turnStartedAt: 10 });
    s = M.turnCompleted(s, { usage: { input: 5, output: 2, cacheRead: 1, cacheWrite: 0 }, reason: 'end' }, 20);
    s = M.turnCompleted(s, { usage: { input: 5, output: 3, cacheRead: 0, cacheWrite: 4 }, reason: 'end' }, 30);
    expect(s.turnId).toBeUndefined();
    expect(s.turnsDone).toBe(2);
    expect(s.totals).toEqual({ input: 10, output: 5, cacheRead: 1, cacheWrite: 4 });
    expect(s.lastTurn.endedAt).toBe(30);
    expect(M.turnCompleted(M.emptySession(), { usage: undefined, reason: 'x' }, 1).totals.input).toBe(0);
  });
  it('usage and model', () => {
    const s = M.withUsage(M.emptySession(), {
      costUsd: 1.5,
      contextPercent: 40,
      contextTokens: 80000,
      contextWindow: 200000,
    });
    expect(s).toMatchObject({ costUsd: 1.5, contextPercent: 40, contextTokens: 80000, contextWindow: 200000 });
    expect(M.withUsage(s, { costUsd: 2 }).contextPercent).toBe(40);
    expect(M.withUsage(s, undefined)).toBe(s);
    expect(M.withModel(s, 'opus').model).toBe('opus');
    expect(M.withModel(s, undefined)).toBe(s);
  });
  it('tool ring keeps 12, newest last; done marks row', () => {
    let s = M.emptySession();
    for (let i = 0; i < 15; i++) s = M.toolStarted(s, `t${i}`, 'Bash', i);
    expect(s.tools).toHaveLength(12);
    expect(s.tools[0].id).toBe('t3');
    expect(s.tools[11].id).toBe('t14');
    const d = M.toolDone(s, 't14', true, 99);
    expect(d.tools[11]).toMatchObject({ doneAt: 99, isError: true });
    expect(s.tools[11].doneAt).toBeUndefined();
    expect(M.toolDone(s, 'zz', false, 1)).toBe(s);
  });
});

describe('format', () => {
  it('fmtDuration', () => {
    expect(F.fmtDuration(0)).toBe('0:00');
    expect(F.fmtDuration(42000)).toBe('0:42');
    expect(F.fmtDuration(192000)).toBe('3:12');
    expect(F.fmtDuration(3725000)).toBe('1:02:05');
    expect(F.fmtDuration(-5)).toBe('0:00');
    expect(F.fmtDuration(NaN)).toBe('0:00');
    expect(F.fmtDuration(100 * 3600000)).toBe('100:00:00');
  });
  it('fmtSeconds', () => {
    expect(F.fmtSeconds(1234)).toBe('1.2s');
    expect(F.fmtSeconds(0)).toBe('0.0s');
    expect(F.fmtSeconds(-1)).toBe('0.0s');
  });
  it('fmtTokens', () => {
    expect(F.fmtTokens(0)).toBe('0');
    expect(F.fmtTokens(999)).toBe('999');
    expect(F.fmtTokens(9000)).toBe('9k');
    expect(F.fmtTokens(9500)).toBe('9.5k');
    expect(F.fmtTokens(212000)).toBe('212k');
    expect(F.fmtTokens(1200000)).toBe('1.2M');
    expect(F.fmtTokens(-4)).toBe('0');
    expect(F.fmtTokens(5e9)).toBe('5B');
  });
  it('fmtCost', () => {
    expect(F.fmtCost(1.836)).toBe('$1.84');
    expect(F.fmtCost(0)).toBe('$0.00');
    expect(F.fmtCost(-2)).toBe('$0.00');
    expect(F.fmtCost(12345.6)).toBe('$12345.60');
  });
  it('bar', () => {
    expect(F.bar(3, 10, 10)).toBe('███░░░░░░░');
    expect(F.bar(0, 0, 4)).toBe('░░░░');
    expect(F.bar(9, 3, 4)).toBe('████');
    expect(F.bar(-1, 3, 4)).toBe('░░░░');
    expect(F.bar(1, 2, 0)).toBe('');
  });
  it('clip and padRight', () => {
    expect(F.clip('hello', 10)).toBe('hello');
    expect(F.clip('hello world', 6)).toBe('hello…');
    expect(F.clip('hello', 0)).toBe('');
    expect(F.clip('hello', 1)).toBe('…');
    expect(F.clip('', 3)).toBe('');
    expect(F.padRight('ab', 5)).toBe('ab   ');
    expect(F.padRight('abcdef', 4)).toBe('abc…');
    expect(F.padRight('x', 0)).toBe('');
  });
  it('staleIn', () => {
    const now = 1_000_000;
    expect(F.staleIn(undefined, now)).toBe('');
    expect(F.staleIn('garbage', now)).toBe('');
    expect(F.staleIn(new Date(now + 11 * 60000).toISOString(), now)).toBe('stale in 11 min');
    expect(F.staleIn(new Date(now + 1000).toISOString(), now)).toBe('stale in 1 min');
    expect(F.staleIn(new Date(now - 1).toISOString(), now)).toBe('stale');
  });
  it('statusGlyph', () => {
    expect(F.statusGlyph('running')).toEqual({ glyph: '▶', tone: 'accent' });
    expect(F.statusGlyph('idle').glyph).toBe('◦');
    expect(F.statusGlyph('waiting').glyph).toBe('◦');
    expect(F.statusGlyph('completed').glyph).toBe('✓');
    expect(F.statusGlyph('failed').tone).toBe('error');
    expect(F.statusGlyph('killed').glyph).toBe('✗');
    expect(F.statusGlyph('pending').glyph).toBe('…');
  });
});
