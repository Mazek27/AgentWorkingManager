import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { OverviewSchema } from '@awm/shared';
import { openDb } from '../db/index.js';
import { EventBus } from '../events.js';
import { createServices, type Services } from './index.js';

let svc: Services;
let sqlite: ReturnType<typeof openDb>['sqlite'];

beforeEach(() => {
  const opened = openDb(':memory:');
  sqlite = opened.sqlite;
  svc = createServices(opened.db, new EventBus());
  vi.useFakeTimers({ toFake: ['Date'] });
});

afterEach(() => {
  vi.useRealTimers();
  sqlite.close();
});

const at = (iso: string) => vi.setSystemTime(new Date(iso));

describe('overview throughput', () => {
  it('counts created/completed per ISO week across projects, once per task, ignoring deleted tasks', () => {
    // Wednesday 2026-03-18; current week starts 2026-03-16, 3 weeks earlier is 2026-02-23.
    at('2026-02-25T10:00:00Z');
    const pa = svc.projects.create({ name: 'alpha' }).id;
    const pb = svc.projects.create({ name: 'beta' }).id;
    svc.tasks.create({ projectId: pa, title: 'old' });
    const reopened = svc.tasks.create({ projectId: pb, title: 'reopened' });
    const doomed = svc.tasks.create({ projectId: pa, title: 'doomed' });
    at('2026-02-26T10:00:00Z');
    svc.tasks.update(reopened.id, { status: 'done' });
    svc.tasks.update(doomed.id, { status: 'done' });
    at('2026-03-02T10:00:00Z');
    svc.tasks.update(reopened.id, { status: 'in_progress' });
    at('2026-03-17T10:00:00Z');
    const fresh = svc.tasks.create({ projectId: pb, title: 'fresh' });
    svc.tasks.update(reopened.id, { status: 'done' });
    svc.tasks.update(fresh.id, { status: 'done' });
    svc.tasks.delete(doomed.id);
    at('2026-03-18T12:00:00Z');

    const o = svc.overview.get();
    expect(OverviewSchema.parse(o)).toEqual(o);
    expect(o.throughput).toHaveLength(8);
    const by = Object.fromEntries(o.throughput.map((w) => [w.weekStart, w]));
    expect(by['2026-02-23']).toMatchObject({ created: 3 - 1, completed: 0, partial: false }); // old + reopened (doomed deleted)
    expect(by['2026-03-16']).toMatchObject({ created: 1, completed: 2, partial: true }); // fresh; reopened (latest done) + fresh
    expect(o.throughput.reduce((n, w) => n + w.completed, 0)).toBe(2);
  });
});
