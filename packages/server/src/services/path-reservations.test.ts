import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { openDb } from '../db/index.js';
import { ConflictError } from '../errors.js';
import { EventBus } from '../events.js';
import { createServices, type Services } from './index.js';

let svc: Services;
let sqlite: ReturnType<typeof openDb>['sqlite'];

beforeEach(() => {
  const opened = openDb(':memory:');
  sqlite = opened.sqlite;
  svc = createServices(opened.db, new EventBus());
});

afterEach(() => sqlite.close());

const agent = (name: string, project = 'demo') => svc.agents.register({ name, project }).agent;
const task = (projectId: string, title = 'T') => svc.tasks.create({ projectId, title });
const activityTypes = (projectId: string) =>
  svc.activity
    .listForProject(projectId, 200)
    .map((a) => a.type)
    .filter((t) => t.startsWith('task.path'));
const notesOf = (taskId: string) => svc.noteEntries.list(taskId).entries.map((e) => e.body);

describe('path reservations service', () => {
  it('normalises and is idempotent per task and pattern', () => {
    const a = agent('alice');
    const t = task(a.projectId);
    const r1 = svc.pathReservations.reserve(t.id, { paths: ['./src//a/', 'src/a', 'x.ts'] }, { agentId: a.id });
    expect(r1.reservations.map((r) => r.pattern).sort()).toEqual(['src/a', 'x.ts']);
    expect(r1.reservations[0]?.taskKey).toBe(t.key);
    const r2 = svc.pathReservations.reserve(t.id, { paths: ['src/a'] }, { agentId: a.id });
    expect(r2.reservations).toHaveLength(2);
    expect(activityTypes(a.projectId)).toEqual(['task.paths_reserved']);
  });

  it('an overlap with another open task warns, adds notes on both tasks and activity, never throws', () => {
    const a = agent('alice');
    const t1 = task(a.projectId, 'one');
    const t2 = task(a.projectId, 'two');
    svc.pathReservations.reserve(t1.id, { paths: ['src/a'] }, { agentId: a.id });
    const r = svc.pathReservations.reserve(t2.id, { paths: ['src/a/b.ts', 'other/y.ts'] }, { agentId: a.id });
    expect(r.warnings).toHaveLength(1);
    expect(r.warnings[0]).toMatchObject({
      pattern: 'src/a/b.ts',
      otherTaskId: t1.id,
      otherTaskKey: t1.key,
      otherPattern: 'src/a',
    });
    expect(r.warnings[0]?.message).toContain(`reserved by ${t1.key}`);
    expect(notesOf(t2.id).some((n) => n.startsWith('warn: path src/a/b.ts reserved by'))).toBe(true);
    expect(notesOf(t1.id).some((n) => n.startsWith('warn:') && n.includes(t2.key as string))).toBe(true);
    expect(activityTypes(a.projectId)).toContain('task.path_conflict');
    expect(svc.tasks.mustGet(t2.id).status).toBe(t2.status);
    // a repeated call warns again but writes no second note
    const again = svc.pathReservations.reserve(t2.id, { paths: ['src/a/b.ts'] }, { agentId: a.id });
    expect(again.warnings).toHaveLength(1);
    expect(notesOf(t2.id).filter((n) => n.startsWith('warn:'))).toHaveLength(1);
  });

  it('ignores reservations of done tasks and of other projects', () => {
    const a = agent('alice');
    const b = agent('bob', 'other');
    const t1 = task(a.projectId);
    const t2 = task(a.projectId);
    const t3 = task(b.projectId);
    svc.pathReservations.reserve(t1.id, { paths: ['src'] }, { agentId: a.id });
    expect(svc.pathReservations.reserve(t3.id, { paths: ['src'] }, { agentId: b.id }).warnings).toEqual([]);
    svc.tasks.update(t1.id, { status: 'done' }, { agentId: a.id });
    expect(svc.pathReservations.reserve(t2.id, { paths: ['src'] }, { agentId: a.id }).warnings).toEqual([]);
  });

  it('releases given patterns or all', () => {
    const a = agent('alice');
    const t = task(a.projectId);
    svc.pathReservations.reserve(t.id, { paths: ['a', 'b', 'c'] }, { agentId: a.id });
    expect(svc.pathReservations.release(t.id, { paths: ['./a', 'zzz'] }, { agentId: a.id })).toEqual({ released: 1 });
    expect(svc.pathReservations.release(t.id, {}, { agentId: a.id })).toEqual({ released: 2 });
    expect(svc.pathReservations.listForTask(t.id)).toEqual([]);
    expect(activityTypes(a.projectId)).toEqual(['task.paths_released', 'task.paths_released', 'task.paths_reserved']);
  });

  it('clears on done, release_task and delete; reserving on a done task is a ConflictError', () => {
    const a = agent('alice');
    const done = task(a.projectId);
    const rel = task(a.projectId);
    const del = task(a.projectId);
    for (const t of [done, rel, del]) svc.pathReservations.reserve(t.id, { paths: ['p'] }, { agentId: a.id });
    expect(svc.pathReservations.listForProject(a.projectId)).toHaveLength(3);

    svc.tasks.update(done.id, { status: 'done' }, { agentId: a.id });
    svc.tasks.claim(rel.id, a.id);
    svc.tasks.release(rel.id, a.id);
    svc.tasks.delete(del.id, { agentId: a.id });
    expect(svc.pathReservations.listForProject(a.projectId)).toEqual([]);
    expect(() => svc.pathReservations.reserve(done.id, { paths: ['q'] }, { agentId: a.id })).toThrow(ConflictError);
  });
});
