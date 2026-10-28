import { and, eq } from 'drizzle-orm';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { type Db, openDb } from '../db/index.js';
import { activity, agents, questions, subtasks, tasks } from '../db/schema.js';
import { EventBus } from '../events.js';
import { createServices, type Services } from './index.js';
import { findFileOverlaps, overlapRefsFor } from './overlap.js';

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

describe('overlap warnings on add_links / claim', () => {
  const warnNotes = (taskId: string) =>
    svc.noteEntries
      .list(taskId, { limit: 100 })
      .entries.map((e) => e.body)
      .filter((b) => b.startsWith('warn: '))
      .reverse();
  const warnedRows = (taskId: string) =>
    db
      .select()
      .from(activity)
      .where(and(eq(activity.taskId, taskId), eq(activity.type, 'task.overlap_warned')))
      .all()
      .map((r) => r.payload);

  const world = () => {
    const { project, mk } = setup();
    const agent = svc.agents.register({ name: 'bob', project: 'demo' }).agent;
    const other = mk('other', 'in_progress', ['a.ts', 'b.ts']);
    const otherKey = svc.tasks.get(other.id)!.key;
    return { project, mk, agent, other, otherKey };
  };

  it('writes a note and task.overlap_warned on both tasks and returns warnings; deduped per (pair, file)', () => {
    const { mk, agent, other, otherKey } = world();
    const me = mk('me', 'in_progress', []);
    const meKey = svc.tasks.get(me.id)!.key;
    const before = { status: svc.tasks.get(other.id)!.status, questions: db.select().from(questions).all().length };

    const res = svc.tasks.addLinks(me.id, { files: ['a.ts', 'z.ts'] }, { agentId: agent.id });
    expect(res.warnings).toEqual([
      {
        kind: 'file_overlap',
        otherTaskId: other.id,
        otherKey,
        otherTitle: 'other',
        otherStatus: 'in_progress',
        files: ['a.ts'],
        message: `a.ts also linked by ${otherKey} (in_progress)`,
      },
    ]);
    expect(warnNotes(me.id)).toEqual([`warn: a.ts also linked by ${otherKey} (in_progress)`]);
    expect(warnNotes(other.id)).toEqual([`warn: a.ts also linked by ${meKey} (in_progress)`]);
    expect(warnedRows(me.id)).toEqual([{ taskId: me.id, otherTaskId: other.id, otherKey, files: ['a.ts'] }]);
    expect(warnedRows(other.id)).toEqual([{ taskId: other.id, otherTaskId: me.id, otherKey: meKey, files: ['a.ts'] }]);

    // The other task links z.ts: new for the pair, so one note on each side, written from its side.
    svc.tasks.addLinks(other.id, { files: ['z.ts'] }, { agentId: agent.id });
    expect(warnNotes(me.id)).toHaveLength(2);
    expect(warnNotes(other.id)).toEqual([
      `warn: a.ts also linked by ${meKey} (in_progress)`,
      `warn: z.ts also linked by ${meKey} (in_progress)`,
    ]);

    // A new file between the same pair -> exactly one more note on each side.
    db.update(tasks)
      .set({ files: ['a.ts', 'b.ts', 'z.ts'] })
      .where(eq(tasks.id, other.id))
      .run();
    const res2 = svc.tasks.addLinks(me.id, { files: ['b.ts'] }, { agentId: agent.id });
    expect(res2.warnings?.[0]?.files).toEqual(['b.ts']);
    expect(warnNotes(me.id)).toHaveLength(3);
    expect(warnNotes(me.id)[2]).toBe(`warn: b.ts also linked by ${otherKey} (in_progress)`);
    expect(warnNotes(other.id)).toHaveLength(3);

    // Never a status change, a question or an agent pause.
    expect(svc.tasks.get(other.id)!.status).toBe(before.status);
    expect(svc.tasks.get(me.id)!.status).toBe('in_progress');
    expect(db.select().from(questions).all()).toHaveLength(before.questions);
    const a = db.select().from(agents).where(eq(agents.id, agent.id)).get()!;
    expect([a.pausedAt, a.stopRequestedAt]).toEqual([null, null]);
  });

  it('a subtask link of an already-warned file returns the warning but writes nothing new', () => {
    const { mk, agent, other } = world();
    const me = mk('me', 'in_progress', [], ['s']);
    svc.tasks.addLinks(me.id, { files: ['a.ts'] }, { agentId: agent.id });
    const subId = db.select().from(subtasks).where(eq(subtasks.taskId, me.id)).get()!.id;
    const res = svc.tasks.addLinks(me.id, { files: ['a.ts'], subtaskId: subId }, { agentId: agent.id });
    expect(res.warnings?.[0]?.otherTaskId).toBe(other.id);
    expect(warnNotes(me.id)).toHaveLength(1);
    expect(warnedRows(other.id)).toHaveLength(1);
  });

  it('no warnings without new overlapping files, nor for a done task', () => {
    const { mk, agent } = world();
    const me = mk('me', 'in_progress', []);
    expect(svc.tasks.addLinks(me.id, { files: ['q.ts'] }, { agentId: agent.id }).warnings).toBeUndefined();
    const done = mk('done', 'done', []);
    expect(svc.tasks.addLinks(done.id, { files: ['a.ts'] }).warnings).toBeUndefined();
    expect(warnNotes(done.id)).toEqual([]);
  });

  it('claim warns about all the task files once; a repeat claim only returns the warnings', () => {
    const { mk, agent, other, otherKey } = world();
    const me = mk('me', 'todo', ['b.ts', 'c.ts']);
    const { task, warnings } = svc.tasks.claimWithWarnings(me.id, agent.id);
    expect(task.status).toBe('in_progress');
    expect(warnings.map((w) => [w.otherTaskId, w.files])).toEqual([[other.id, ['b.ts']]]);
    expect(warnNotes(me.id)).toEqual([`warn: b.ts also linked by ${otherKey} (in_progress)`]);
    expect(warnedRows(other.id)).toHaveLength(1);
    expect(svc.tasks.get(other.id)!.status).toBe('in_progress');

    const again = svc.tasks.claimWithWarnings(me.id, agent.id);
    expect(again.warnings).toHaveLength(1);
    expect(warnNotes(me.id)).toHaveLength(1);
    // The plain claim keeps returning the task detail.
    expect(svc.tasks.claim(me.id, agent.id).id).toBe(me.id);
  });
});

describe('task list item overlaps (AWM-586)', () => {
  it('marks open tasks that share files, drops them once the other task is done', () => {
    const { project, mk, subFiles } = setup();
    const a = mk('a', 'in_progress', ['a.ts']);
    const b = mk('b', 'in_review', ['x.ts'], ['s']);
    subFiles(b.id, ['a.ts']);
    const c = mk('c', 'in_progress', ['q.ts']);
    const todo = mk('todo', 'todo', ['a.ts']);

    const map = overlapRefsFor(
      db,
      [a, b, c, todo].map((t) => ({
        id: t.id,
        projectId: project.id,
        status: db.select().from(tasks).where(eq(tasks.id, t.id)).get()?.status ?? '',
      })),
    );
    expect(map.get(a.id)).toEqual([expect.objectContaining({ otherTaskId: b.id, otherStatus: 'in_review' })]);
    expect(map.get(b.id)).toEqual([expect.objectContaining({ otherTaskId: a.id, otherStatus: 'in_progress' })]);
    expect(map.has(c.id)).toBe(false);
    expect(map.has(todo.id)).toBe(false);

    const list = svc.tasks.list(project.id);
    expect(list.find((t) => t.id === a.id)?.overlaps?.[0]?.otherKey).toMatch(/^[A-Z0-9]+-\d+$/);
    expect(list.find((t) => t.id === c.id)?.overlaps).toBeUndefined();

    db.update(tasks).set({ status: 'done' }).where(eq(tasks.id, b.id)).run();
    expect(svc.tasks.list(project.id).find((t) => t.id === a.id)?.overlaps).toBeUndefined();
  });
});
