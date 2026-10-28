import { eq } from 'drizzle-orm';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { type Db, openDb } from '../db/index.js';
import { subtasks, tasks } from '../db/schema.js';
import { EventBus } from '../events.js';
import { createServices, type Services } from './index.js';
import { findFileOverlaps } from './overlap.js';

let svc: Services;
let db: Db;
let sqlite: ReturnType<typeof openDb>['sqlite'];

beforeEach(() => {
  const opened = openDb(':memory:');
  sqlite = opened.sqlite;
  db = opened.db;
  svc = createServices(db, new EventBus());
});
afterEach(() => sqlite.close());

const setup = () => {
  const { project } = svc.agents.register({ name: 'alice', project: 'demo' });
  const mk = (
    title: string,
    status: 'todo' | 'in_progress' | 'in_review' | 'done',
    files: string[],
    subs: string[] = [],
  ) => {
    const t = svc.tasks.create({ projectId: project.id, title, subtasks: subs.map((s) => ({ title: s })) });
    db.update(tasks).set({ status, files }).where(eq(tasks.id, t.id)).run();
    return t;
  };
  const subFiles = (taskId: string, files: string[]) =>
    db.update(subtasks).set({ files }).where(eq(subtasks.taskId, taskId)).run();
  return { project, mk, subFiles };
};

describe('findFileOverlaps', () => {
  it('finds open tasks sharing task and subtask files, sorted by number with sorted files', () => {
    const { project, mk, subFiles } = setup();
    const me = mk('me', 'in_progress', ['a.ts', 'b.ts'], ['s']);
    subFiles(me.id, ['c.ts']);
    const o2 = mk('other2', 'in_progress', ['c.ts', 'x.ts']);
    const o1 = mk('other1', 'in_review', ['z.ts'], ['s']);
    subFiles(o1.id, ['b.ts', 'a.ts']);
    mk('nothing', 'in_progress', ['q.ts']);

    const res = findFileOverlaps(db, { projectId: project.id, taskId: me.id });
    expect(res.map((r) => [r.otherTaskId, r.otherStatus, r.files])).toEqual([
      [o2.id, 'in_progress', ['c.ts']],
      [o1.id, 'in_review', ['a.ts', 'b.ts']],
    ]);
    expect(res[0]?.otherKey).toMatch(/^[A-Z0-9]+-\d+$/);
    expect(res[0]?.otherTitle).toBe('other2');
  });

  it('limits the check to the given files', () => {
    const { project, mk } = setup();
    const me = mk('me', 'in_progress', ['a.ts', 'b.ts']);
    mk('o', 'in_progress', ['a.ts', 'b.ts']);
    const res = findFileOverlaps(db, { projectId: project.id, taskId: me.id, files: ['b.ts', 'nope.ts'] });
    expect(res).toHaveLength(1);
    expect(res[0]?.files).toEqual(['b.ts']);
    expect(findFileOverlaps(db, { projectId: project.id, taskId: me.id, files: [] })).toEqual([]);
  });

  it('ignores todo, done, archived, trashed, itself and other projects', () => {
    const { project, mk } = setup();
    const me = mk('me', 'in_progress', ['a.ts']);
    mk('todo', 'todo', ['a.ts']);
    mk('done', 'done', ['a.ts']);
    const arch = mk('arch', 'in_progress', ['a.ts']);
    db.update(tasks).set({ archivedAt: new Date().toISOString() }).where(eq(tasks.id, arch.id)).run();
    const trash = mk('trash', 'in_progress', ['a.ts']);
    svc.tasks.delete(trash.id);
    const { project: p2 } = svc.agents.register({ name: 'bob', project: 'other' });
    const foreign = svc.tasks.create({ projectId: p2.id, title: 'foreign' });
    db.update(tasks)
      .set({ status: 'in_progress', files: ['a.ts'] })
      .where(eq(tasks.id, foreign.id))
      .run();

    expect(findFileOverlaps(db, { projectId: project.id, taskId: me.id })).toEqual([]);
  });

  it('ignores trashed subtasks of the other task', () => {
    const { project, mk, subFiles } = setup();
    const me = mk('me', 'in_progress', ['a.ts']);
    const o = mk('o', 'in_progress', [], ['s']);
    subFiles(o.id, ['a.ts']);
    expect(findFileOverlaps(db, { projectId: project.id, taskId: me.id })).toHaveLength(1);
    const sub = db.select().from(subtasks).where(eq(subtasks.taskId, o.id)).get();
    svc.subtasks.delete(sub!.id);
    expect(findFileOverlaps(db, { projectId: project.id, taskId: me.id })).toEqual([]);
  });
});
