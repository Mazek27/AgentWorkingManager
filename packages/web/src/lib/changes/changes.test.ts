import type { ChangeMetric, ProjectChanges } from '@awm/shared';
import { describe, expect, it } from 'vitest';
import { changeRows, isQuiet, mergeChanges } from './changes';
import { readVisit, resolveSince, VISIT_KEY, writeVisit } from './since';

const m = (current: number, previous: number | null): ChangeMetric => ({ current, previous });
const changes = (over: Partial<ProjectChanges> = {}): ProjectChanges => ({
  projectId: 'p1',
  since: '2026-11-02T08:00:00.000Z',
  until: '2026-11-03T08:00:00.000Z',
  previousSince: '2026-11-01T08:00:00.000Z',
  done: m(0, 0),
  newQuestions: m(0, 0),
  blocked: m(0, null),
  inReview: m(0, null),
  orphaned: m(0, null),
  costUsd: m(0, 0),
  ...over,
});
const row = (c: ProjectChanges, key: string) => changeRows(c).find((r) => r.key === key)!;

describe('changeRows', () => {
  it('judges done up as good and down as bad', () => {
    expect(row(changes({ done: m(5, 2) }), 'done')).toMatchObject({
      value: 5,
      change: '+3 vs 2 before',
      tone: 'good',
      direction: 'up',
    });
    expect(row(changes({ done: m(1, 4) }), 'done')).toMatchObject({
      change: '-3 vs 4 before',
      tone: 'bad',
      direction: 'down',
    });
  });

  it('judges questions down as good and up as bad', () => {
    expect(row(changes({ newQuestions: m(1, 3) }), 'newQuestions')).toMatchObject({ tone: 'good', direction: 'down' });
    expect(row(changes({ newQuestions: m(4, 1) }), 'newQuestions')).toMatchObject({ tone: 'bad', direction: 'up' });
  });

  it('is neutral and arrowless when nothing changed', () => {
    expect(row(changes({ done: m(2, 2) }), 'done')).toMatchObject({
      change: 'same as before',
      tone: 'neutral',
      direction: null,
    });
  });

  it('treats the board-state counters as alarms without an arrow', () => {
    expect(row(changes({ blocked: m(2, null) }), 'blocked')).toMatchObject({
      change: 'right now',
      tone: 'bad',
      direction: null,
    });
    expect(row(changes(), 'blocked').tone).toBe('good');
    expect(row(changes({ orphaned: m(1, null) }), 'orphaned').tone).toBe('bad');
    expect(row(changes({ inReview: m(3, null) }), 'inReview').tone).toBe('neutral');
  });

  it('never judges the cost, formats it as USD with a direction', () => {
    const r = row(changes({ costUsd: m(2.5, 1) }), 'costUsd');
    expect(r).toMatchObject({ tone: 'neutral', direction: 'up', change: '+$1.50 vs $1.00 before' });
    expect(r.format).toMatchObject({ style: 'currency', currency: 'USD' });
    expect(row(changes({ costUsd: m(0.5, 1) }), 'costUsd')).toMatchObject({ tone: 'neutral', direction: 'down' });
  });

  it('lists the six rows in order', () => {
    expect(changeRows(changes()).map((r) => r.key)).toEqual([
      'done',
      'newQuestions',
      'blocked',
      'inReview',
      'orphaned',
      'costUsd',
    ]);
  });
});

describe('mergeChanges / isQuiet', () => {
  it('sums projects and keeps previous null when any is null', () => {
    const a = changes({ done: m(1, 2), blocked: m(1, null), costUsd: m(0.1, 0.2) });
    const b = changes({ projectId: 'p2', done: m(2, 1), blocked: m(2, null), costUsd: m(0.2, 0.1) });
    const merged = mergeChanges([a, b])!;
    expect(merged.done).toEqual(m(3, 3));
    expect(merged.blocked).toEqual(m(3, null));
    expect(merged.costUsd).toEqual(m(0.3, 0.3));
    expect(merged.projectId).toBe('');
    expect(mergeChanges([a])!.projectId).toBe('p1');
    expect(mergeChanges([])).toBeNull();
  });

  it('is quiet only when every counter is zero', () => {
    expect(isQuiet(changes())).toBe(true);
    expect(isQuiet(changes({ done: m(0, 1) }))).toBe(false);
    expect(isQuiet(changes({ blocked: m(1, null) }))).toBe(false);
  });
});

describe('resolveSince', () => {
  const now = Date.parse('2026-11-03T12:34:56Z');
  it('uses the last visit, rounded down to the minute', () => {
    expect(resolveSince('2026-11-02T18:40:30Z', now)).toEqual({ since: '2026-11-02T18:40:00.000Z', firstVisit: false });
  });
  it('gives the last 24 hours on a first visit or an unreadable value', () => {
    for (const v of [null, undefined, '', 'yesterday']) {
      expect(resolveSince(v, now)).toEqual({ since: '2026-11-02T12:34:00.000Z', firstVisit: true });
    }
  });
  it('gives the last 24 hours for a visit less than an hour ago', () => {
    expect(resolveSince('2026-11-03T12:00:00Z', now)).toEqual({ since: '2026-11-02T12:34:00.000Z', firstVisit: false });
  });
  it('stays inside the 30 day limit of the server', () => {
    const { since } = resolveSince('2026-01-01T00:00:00Z', now);
    expect(now - Date.parse(since)).toBeLessThanOrEqual(30 * 86_400_000);
  });
});

describe('visit storage', () => {
  it('round-trips through a storage and survives a missing or throwing one', () => {
    const data = new Map<string, string>();
    const storage = {
      getItem: (k: string) => data.get(k) ?? null,
      setItem: (k: string, v: string) => void data.set(k, v),
    };
    expect(readVisit(storage)).toBeNull();
    writeVisit(Date.parse('2026-11-03T12:00:00Z'), storage);
    expect(data.get(VISIT_KEY)).toBe('2026-11-03T12:00:00.000Z');
    expect(readVisit(storage)).toBe('2026-11-03T12:00:00.000Z');
    const broken = {
      getItem: () => {
        throw new Error('blocked');
      },
      setItem: () => {
        throw new Error('blocked');
      },
    };
    expect(readVisit(broken)).toBeNull();
    expect(() => writeVisit(1, broken)).not.toThrow();
    expect(readVisit(undefined)).toBeNull();
  });
});
