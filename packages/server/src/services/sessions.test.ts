import { SESSION_GAP_MS, TIMELINE_SESSION_TASKS_MAX } from '@awm/shared';
import { describe, expect, it } from 'vitest';
import { actorKey, buildSessions, isActorActivity, type SessionRow } from './sessions.js';

const T0 = Date.parse('2026-01-01T00:00:00.000Z');
const MIN = 60_000;
const at = (min: number) => new Date(T0 + min * MIN).toISOString();
const A = { agentId: 'a1', agentName: 'alice' };
const UI = { agentId: null, agentName: null };

const row = (
  min: number,
  type: SessionRow['type'],
  who: typeof A | typeof UI,
  extra: Partial<SessionRow> = {},
): SessionRow => ({
  type,
  taskId: null,
  payload: {},
  createdAt: at(min),
  ...who,
  ...extra,
});
const opts = { gapMs: 10 * MIN, now: T0 + 24 * 60 * MIN };
const spans = (rows: SessionRow[], o: Parameters<typeof buildSessions>[1] = opts, key = 'a1') =>
  buildSessions(rows, o)
    .get(key)
    ?.sessions.map((s) => [(s.start - T0) / MIN, (s.end - T0) / MIN, s.eventCount]);

describe('buildSessions (shared by metrics and timeline)', () => {
  it('groups rows within the gap into one session', () => {
    expect(spans([row(0, 'note.added', A), row(2, 'note.added', A), row(4, 'note.added', A)])).toEqual([[0, 4, 3]]);
  });

  it('splits on a gap over gapMs and on agent.registered', () => {
    const rows = [
      row(0, 'note.added', A),
      row(15, 'note.added', A),
      row(16, 'agent.registered', A),
      row(17, 'note.added', A),
    ];
    expect(spans(rows)).toEqual([
      [0, 0, 1],
      [15, 15, 1],
      [16, 17, 2],
    ]);
    // Same rows, metrics' 30 min gap: the first two merge.
    expect(spans(rows, { ...opts, gapMs: SESSION_GAP_MS })).toEqual([
      [0, 15, 2],
      [16, 17, 2],
    ]);
  });

  it('extends the latest session to lastSeenAt within the gap, capped at now', () => {
    const rows = [row(0, 'note.added', A)];
    expect(spans(rows, { ...opts, lastSeenAt: () => T0 + 8 * MIN })).toEqual([[0, 8, 1]]);
    expect(spans(rows, { ...opts, lastSeenAt: () => T0 + 11 * MIN })).toEqual([[0, 0, 1]]);
    expect(spans(rows, { ...opts, now: T0 + 5 * MIN, lastSeenAt: () => T0 + 8 * MIN })).toEqual([[0, 5, 1]]);
  });

  it('agent.stale ends the session at its lastSeenAt; sweep rows and auto archive are not activity', () => {
    const rows = [
      row(0, 'note.added', A),
      row(9, 'agent.stale', A, { payload: { lastSeenAt: at(3) } }),
      row(9, 'task.orphaned', A, { taskId: 't1' }),
      row(10, 'note.added', A),
      row(12, 'task.archived', UI, { taskId: 't1', payload: { auto: true } }),
    ];
    expect(spans(rows)).toEqual([
      [0, 3, 1],
      [10, 10, 1],
    ]);
    // Due notifications are system rows without an actor: no UI session, not counted for the agent either.
    const due = [
      row(0, 'note.added', A),
      row(1, 'task.due_soon', UI, { taskId: 't1' }),
      row(2, 'task.overdue', UI, { taskId: 't1' }),
    ];
    expect(spans(due)).toEqual([[0, 0, 1]]);
    expect(spans(due, opts, '')).toBeUndefined();
    expect(isActorActivity(due[1]!)).toBe(false);
    expect(isActorActivity(due[2]!)).toBe(false);
    expect(buildSessions(rows, opts).has(actorKey(null))).toBe(false);
    expect(buildSessions(rows, opts).get('a1')!.lastRowAt).toBe(T0 + 10 * MIN);
    expect(isActorActivity(rows[1]!)).toBe(false);
    expect(isActorActivity(rows[4]!)).toBe(false);
    expect(isActorActivity(rows[0]!)).toBe(true);
  });

  it('keeps distinct task ids, most recent first, capped', () => {
    const rows = Array.from({ length: TIMELINE_SESSION_TASKS_MAX + 2 }, (_, i) =>
      row(i * 0.1, 'note.added', A, { taskId: `t${i}` }),
    );
    rows.push(row(2, 'note.added', A, { taskId: 't3' }));
    const ids = buildSessions(rows, opts).get('a1')!.sessions[0]!.taskIds;
    expect(ids).toHaveLength(TIMELINE_SESSION_TASKS_MAX);
    expect(ids[0]).toBe('t3');
    expect(ids[1]).toBe(`t${TIMELINE_SESSION_TASKS_MAX + 1}`);
    expect(new Set(ids).size).toBe(ids.length);
  });

  it('groups UI rows under the empty key with the denormalised name of agents', () => {
    const result = buildSessions([row(0, 'task.created', UI, { taskId: 't1' }), row(1, 'note.added', A)], opts);
    expect(result.get('')).toMatchObject({ agentId: null, name: null, sessions: [{ eventCount: 1, taskIds: ['t1'] }] });
    expect(result.get('a1')!.name).toBe('alice');
  });
});
