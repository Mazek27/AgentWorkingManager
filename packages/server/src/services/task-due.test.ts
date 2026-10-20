import { addDays, daysBetween, TaskFilterSchema, TaskPageQuerySchema, utcDay } from '@awm/shared';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { openDb } from '../db/index.js';
import { InvalidInputError } from '../errors.js';
import { EventBus } from '../events.js';
import { createServices, type Services } from './index.js';

// Due dates (CONTRACT "Due dates"): the `due` list filter, `today`, and `sort=due` keyset paging.

// Load (AWM-536): a file-level failure of this file was seen once in a `vitest related` run at load 30-40 and passed
// alone. It did not reproduce in 20 runs of the file and 3 runs of src/services under a 32-process CPU hog (load ~50,
// `--retry=0`): no test here waits on a real timer (only `Date` is faked, after `openDb`, which takes ~0.3-0.4 s
// loaded, far below the 15 s hook timeout). A file-level failure is a collect error or a lost worker, which `retry`
// does not cover; the likely causes lie outside this file: `@awm/shared` dist (the value imports above) rebuilt or
// missing while the file was imported (build shared before a run, never during one), or a vitest worker killed on an
// overloaded host. The hooks below still clean up only what their beforeEach set up, so a failing setup reports its
// own error instead of a second one from a stale or missing handle.
let svc: Services;
let close: (() => void) | undefined;

beforeEach(() => {
  const { sqlite, db } = openDb(':memory:');
  close = () => sqlite.close();
  svc = createServices(db, new EventBus());
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date('2026-10-13T12:00:00Z'));
});

afterEach(() => {
  vi.useRealTimers();
  close?.();
  close = undefined;
});

const setup = () => svc.agents.register({ name: 'alice', project: 'demo' }).project;
const titles = (list: { title: string }[]) => list.map((t) => t.title).sort();
const list = (projectId: string, q: Record<string, string>) => svc.tasks.list(projectId, TaskFilterSchema.parse(q));

describe('date helpers', () => {
  it('utcDay, addDays and daysBetween work on calendar days across month / year ends', () => {
    expect(utcDay(Date.parse('2026-10-13T23:59:59Z'))).toBe('2026-10-13');
    expect(addDays('2026-12-31', 1)).toBe('2027-01-01');
    expect(addDays('2026-03-01', -1)).toBe('2026-02-28');
    expect(addDays('2026-03-28', 2)).toBe('2026-03-30');
    expect(daysBetween('2026-10-10', '2026-10-13')).toBe(3);
    expect(daysBetween('2026-10-13', '2026-10-10')).toBe(-3);
  });
});

describe('due filter', () => {
  it('overdue / soon / none / any (UTC today by default, `today` overrides)', () => {
    const project = setup();
    const mk = (title: string, dueDate?: string) =>
      svc.tasks.create({ projectId: project.id, title, ...(dueDate ? { dueDate } : {}) });
    mk('past', '2026-10-12');
    mk('today', '2026-10-13');
    mk('in2', '2026-10-15');
    mk('in3', '2026-10-16');
    mk('none');
    const done = mk('done-past', '2026-10-01');
    svc.tasks.update(done.id, { status: 'done' });
    const archived = mk('archived-past', '2026-10-01');
    svc.tasks.update(archived.id, { status: 'done', archived: true });
    svc.tasks.delete(mk('deleted-past', '2026-10-01').id);

    expect(titles(list(project.id, { due: 'overdue' }))).toEqual(['past']);
    expect(titles(list(project.id, { due: 'soon' }))).toEqual(['in2', 'today']);
    expect(titles(list(project.id, { due: 'none' }))).toEqual(['none']);
    expect(titles(list(project.id, { due: 'any' }))).toEqual(['done-past', 'in2', 'in3', 'past', 'today']);
    // Archived tasks are never overdue, even with includeArchived.
    expect(titles(list(project.id, { due: 'overdue', includeArchived: 'true' }))).toEqual(['past']);
    // The caller's day: three days later everything up to the 15th is overdue, the 16th is due soon.
    expect(titles(list(project.id, { due: 'overdue', today: '2026-10-16' }))).toEqual(['in2', 'past', 'today']);
    expect(titles(list(project.id, { due: 'soon', today: '2026-10-16' }))).toEqual(['in3']);
    expect(() => TaskFilterSchema.parse({ due: 'later' })).toThrow();
    expect(() => TaskFilterSchema.parse({ today: '2026-13-01' })).toThrow();
    expect(TaskFilterSchema.parse({ due: '', today: ' ' })).toEqual({});
  });

  it('in_review counts as open', () => {
    const project = setup();
    svc.projects.update(project.id, { reviewRequired: true });
    const t = svc.tasks.create({ projectId: project.id, title: 'review', dueDate: '2026-10-01' });
    svc.tasks.update(t.id, { status: 'in_review' });
    expect(titles(list(project.id, { due: 'overdue' }))).toEqual(['review']);
  });
});

describe('sort=due paging', () => {
  const page = (projectId: string, q: Record<string, string | number>) =>
    svc.tasks.page(projectId, TaskPageQuerySchema.parse(q));

  it('walks dated tasks ascending, then undated ones, each task exactly once, at every page size', () => {
    const project = setup();
    const specs: [string, string | undefined][] = [
      ['n1', undefined],
      ['d20', '2026-10-20'],
      ['d15a', '2026-10-15'],
      ['n2', undefined],
      ['d15b', '2026-10-15'],
      ['d01', '2026-10-01'],
      ['n3', undefined],
    ];
    for (const [title, dueDate] of specs)
      svc.tasks.create({ projectId: project.id, title, ...(dueDate ? { dueDate } : {}) });
    const expected = ['d01', 'd15a', 'd15b', 'd20', 'n1', 'n2', 'n3'];
    for (const limit of [1, 2, 3, 4, 10]) {
      const seen: string[] = [];
      let cursor: string | null = null;
      let total = 0;
      do {
        const p = page(project.id, { sort: 'due', limit, ...(cursor ? { cursor } : {}) });
        seen.push(...p.items.map((t) => t.title));
        cursor = p.nextCursor;
        total = p.total;
      } while (cursor);
      expect({ limit, seen }).toEqual({ limit, seen: expected });
      expect(total).toBe(7);
    }
    const filtered = page(project.id, { sort: 'due', due: 'overdue', today: '2026-10-16' });
    expect(filtered.items.map((t) => t.title)).toEqual(['d01', 'd15a', 'd15b']);
  });

  it('rejects a cursor from another sort', () => {
    const project = setup();
    for (const title of ['a', 'b', 'c']) svc.tasks.create({ projectId: project.id, title });
    const p = page(project.id, { limit: 1 });
    expect(p.nextCursor).not.toBeNull();
    expect(() => page(project.id, { sort: 'due', limit: 1, cursor: p.nextCursor! })).toThrow(InvalidInputError);
    const due = page(project.id, { sort: 'due', limit: 1 });
    expect(() => page(project.id, { sort: 'priority', limit: 1, cursor: due.nextCursor! })).toThrow(InvalidInputError);
  });
});
