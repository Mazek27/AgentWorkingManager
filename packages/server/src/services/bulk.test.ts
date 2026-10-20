import { BulkUpdateTasksInput, type ServerEvent } from '@awm/shared';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { openDb } from '../db/index.js';
import { ConflictError, NotFoundError } from '../errors.js';
import { EventBus } from '../events.js';
import { createServices, type Services } from './index.js';

let svc: Services;
let events: ServerEvent[];
let sqlite: ReturnType<typeof openDb>['sqlite'];

beforeEach(() => {
  const opened = openDb(':memory:');
  sqlite = opened.sqlite;
  const bus = new EventBus();
  events = [];
  bus.subscribe((e) => events.push(e));
  svc = createServices(opened.db, bus);
});

afterEach(() => sqlite.close());

const setup = () => {
  const { agent, project } = svc.agents.register({ name: 'alice', project: 'demo' });
  events.length = 0;
  return { agent, project, actor: { agentId: agent.id } };
};
// The sprints service comes later: rows go in directly (CONTRACT "Sprints").
const insertSprint = (projectId: string, id: string, name: string, state: 'planned' | 'active' | 'completed') => {
  const ts = new Date().toISOString();
  sqlite
    .prepare(
      'INSERT INTO sprints (id, project_id, name, start_date, end_date, state, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
    )
    .run(id, projectId, name, '2026-10-01', '2026-10-14', state, ts, ts);
  return id;
};
const sprintOf = (taskId: string) => svc.tasks.mustGet(taskId).sprintId;
const labelNames = (taskId: string) => svc.tasks.mustGet(taskId).labels.map((l) => l.name);
const types = (taskId: string) => svc.tasks.mustGet(taskId).activity.map((a) => a.type);

describe('tasks.bulkUpdate', () => {
  it('applies status, priority, milestone and assignee to every task with per-task activity and events', () => {
    const { project, agent } = setup();
    const m = svc.milestones.create(project.id, { name: 'v1' });
    const a = svc.tasks.create({ projectId: project.id, title: 'A' });
    const b = svc.tasks.create({ projectId: project.id, title: 'B', priority: 'p1' });
    events.length = 0;
    const res = svc.tasks.bulkUpdate(project.id, {
      ids: [a.id, b.id, a.id],
      patch: { status: 'blocked', priority: 'p1', milestoneId: m.id, assignedAgentId: agent.id },
    });
    expect(res.changed).toEqual([a.id, b.id]);
    for (const id of [a.id, b.id]) {
      const t = svc.tasks.mustGet(id);
      expect([t.status, t.priority, t.milestoneId, t.assignedAgentId]).toEqual(['blocked', 'p1', m.id, agent.id]);
      expect(types(id)).toContain('task.status_changed');
    }
    expect(events.filter((e) => e.type === 'task.changed').map((e) => (e as { taskId?: string }).taskId)).toEqual(
      expect.arrayContaining([a.id, b.id]),
    );
  });

  it('sets and clears dueDate per task with task.updated {changed, before}; a task already on the date is a no-op', () => {
    const { project } = setup();
    const a = svc.tasks.create({ projectId: project.id, title: 'A', dueDate: '2026-10-20' });
    const b = svc.tasks.create({ projectId: project.id, title: 'B' });
    const c = svc.tasks.create({ projectId: project.id, title: 'C', dueDate: '2026-11-01' });
    const set = svc.tasks.bulkUpdate(project.id, { ids: [a.id, b.id, c.id], patch: { dueDate: '2026-11-01' } });
    expect(set.changed).toEqual([a.id, b.id]);
    for (const id of [a.id, b.id, c.id]) expect(svc.tasks.mustGet(id).dueDate).toBe('2026-11-01');
    expect(svc.tasks.mustGet(a.id).activity[0]).toMatchObject({
      type: 'task.updated',
      payload: { changed: ['dueDate'], before: { dueDate: '2026-10-20' } },
    });
    expect(svc.tasks.mustGet(b.id).activity[0]).toMatchObject({
      type: 'task.updated',
      payload: { changed: ['dueDate'], before: { dueDate: null } },
    });
    expect(svc.tasks.mustGet(c.id).activity.filter((x) => x.type === 'task.updated')).toHaveLength(0);
    const cleared = svc.tasks.bulkUpdate(project.id, { ids: [a.id, b.id], patch: { dueDate: null } });
    expect(cleared.changed).toEqual([a.id, b.id]);
    for (const id of [a.id, b.id]) expect(svc.tasks.mustGet(id).dueDate).toBeNull();
    expect(svc.tasks.mustGet(a.id).activity[0]).toMatchObject({
      payload: { changed: ['dueDate'], before: { dueDate: '2026-11-01' } },
    });
  });

  it('rejects an invalid dueDate in the BulkUpdateTasksInput schema', () => {
    expect(BulkUpdateTasksInput.safeParse({ ids: ['x'], patch: { dueDate: '2026-13-40' } }).success).toBe(false);
    expect(BulkUpdateTasksInput.safeParse({ ids: ['x'], patch: { dueDate: null } }).success).toBe(true);
  });

  it('leaves out a task the patch does not change', () => {
    const { project } = setup();
    const a = svc.tasks.create({ projectId: project.id, title: 'A', priority: 'p0' });
    const b = svc.tasks.create({ projectId: project.id, title: 'B' });
    expect(svc.tasks.bulkUpdate(project.id, { ids: [a.id, b.id], patch: { priority: 'p0' } }).changed).toEqual([b.id]);
  });

  it('adds and removes labels per task, keeping the others', () => {
    const { project } = setup();
    const bug = svc.labels.create(project.id, { name: 'bug' });
    const ui = svc.labels.create(project.id, { name: 'ui' });
    svc.labels.create(project.id, { name: 'api' });
    const a = svc.tasks.create({ projectId: project.id, title: 'A', labels: ['api', 'ui'] });
    const b = svc.tasks.create({ projectId: project.id, title: 'B' });
    svc.tasks.bulkUpdate(project.id, { ids: [a.id, b.id], patch: { addLabelIds: [bug.id], removeLabelIds: [ui.id] } });
    expect(labelNames(a.id)).toEqual(['api', 'bug']);
    expect(labelNames(b.id)).toEqual(['bug']);
  });

  it('is all or nothing: archiving a task that is not done fails the batch', () => {
    const { project } = setup();
    const done = svc.tasks.create({ projectId: project.id, title: 'D', status: 'done' });
    const open = svc.tasks.create({ projectId: project.id, title: 'O' });
    expect(() => svc.tasks.bulkUpdate(project.id, { ids: [done.id, open.id], patch: { archived: true } })).toThrow(
      ConflictError,
    );
    expect(svc.tasks.mustGet(done.id).archivedAt).toBeNull();
    // With status done in the same patch both become done and archived.
    svc.tasks.bulkUpdate(project.id, { ids: [done.id, open.id], patch: { status: 'done', archived: true } });
    expect(svc.tasks.mustGet(open.id).archivedAt).not.toBeNull();
  });

  it('rejects unknown ids and tasks of another project, writing nothing', () => {
    const { project } = setup();
    const other = svc.projects.create({ name: 'other' });
    const a = svc.tasks.create({ projectId: project.id, title: 'A' });
    const x = svc.tasks.create({ projectId: other.id, title: 'X' });
    expect(() => svc.tasks.bulkUpdate(project.id, { ids: [a.id, 'nope'], patch: { priority: 'p0' } })).toThrow(
      NotFoundError,
    );
    expect(() => svc.tasks.bulkUpdate(project.id, { ids: [a.id, x.id], patch: { priority: 'p0' } })).toThrow(
      ConflictError,
    );
    expect(svc.tasks.mustGet(a.id).priority).toBe('p2');
  });

  it('moves tasks into a sprint and back to the backlog; a completed target writes nothing', () => {
    const { project } = setup();
    const s1 = insertSprint(project.id, 'sp1', 'S1', 'planned');
    const done = insertSprint(project.id, 'sp0', 'S0', 'completed');
    const a = svc.tasks.create({ projectId: project.id, title: 'A' });
    const b = svc.tasks.create({ projectId: project.id, title: 'B', sprintId: s1 });
    expect(svc.tasks.bulkUpdate(project.id, { ids: [a.id, b.id], patch: { sprintId: s1 } }).changed).toEqual([a.id]);
    expect(svc.tasks.mustGet(a.id).activity.find((x) => x.type === 'task.updated')?.payload).toMatchObject({
      changed: ['sprintId'],
      sprintId: { from: null, to: s1 },
      before: { sprintId: null },
    });
    expect(() => svc.tasks.bulkUpdate(project.id, { ids: [a.id, b.id], patch: { sprintId: done } })).toThrow(
      'Sprint S0 is completed (read-only)',
    );
    expect([sprintOf(a.id), sprintOf(b.id)]).toEqual([s1, s1]);
    expect(svc.tasks.bulkUpdate(project.id, { ids: [a.id, b.id], patch: { sprintId: null } }).changed).toEqual([
      a.id,
      b.id,
    ]);
    expect([sprintOf(a.id), sprintOf(b.id)]).toEqual([null, null]);
  });
});

describe('tasks.moveTasks', () => {
  it('moves tasks out of a completed sprint into the target, skipping the ones already there', () => {
    const { project, actor } = setup();
    const done = insertSprint(project.id, 'sp0', 'S0', 'completed');
    const next = insertSprint(project.id, 'sp1', 'S1', 'planned');
    const a = svc.tasks.create({ projectId: project.id, title: 'A' });
    const b = svc.tasks.create({ projectId: project.id, title: 'B', sprintId: next });
    sqlite.prepare('UPDATE tasks SET sprint_id = ? WHERE id = ?').run(done, a.id);
    events.length = 0;
    expect(svc.tasks.moveTasks([a.id, b.id], next, actor)).toEqual([a.id]);
    expect([sprintOf(a.id), sprintOf(b.id)]).toEqual([next, next]);
    const row = svc.tasks.mustGet(a.id).activity.find((x) => x.type === 'task.updated')!;
    expect(row.agentId).toBe(actor.agentId);
    expect(row.payload).toEqual({
      changed: ['sprintId'],
      sprintId: { from: done, to: next },
      before: { sprintId: done },
    });
    expect(events.filter((e) => e.type === 'task.changed').map((e) => e.taskId)).toEqual([a.id]);
    // To the backlog.
    expect(svc.tasks.moveTasks([a.id, b.id], null, actor)).toEqual([a.id, b.id]);
    expect([sprintOf(a.id), sprintOf(b.id)]).toEqual([null, null]);
  });

  it('guards the target only (completed / other project) and writes nothing on failure', () => {
    const { project } = setup();
    const done = insertSprint(project.id, 'sp0', 'S0', 'completed');
    const other = svc.projects.create({ name: 'other' });
    const foreign = insertSprint(other.id, 'spx', 'X', 'planned');
    const a = svc.tasks.create({ projectId: project.id, title: 'A' });
    expect(() => svc.tasks.moveTasks([a.id], done)).toThrow(ConflictError);
    expect(() => svc.tasks.moveTasks([a.id], foreign)).toThrow('Sprint X belongs to another project');
    expect(() => svc.tasks.moveTasks(['nope'], null)).toThrow(NotFoundError);
    expect(sprintOf(a.id)).toBeNull();
  });

  it('nests inside an outer transaction: a later failure there rolls the moves back', () => {
    const { project } = setup();
    const next = insertSprint(project.id, 'sp1', 'S1', 'planned');
    const a = svc.tasks.create({ projectId: project.id, title: 'A' });
    expect(() =>
      sqlite
        .transaction(() => {
          expect(svc.tasks.moveTasks([a.id], next)).toEqual([a.id]);
          throw new Error('boom');
        })
        .immediate(),
    ).toThrow('boom');
    expect(sprintOf(a.id)).toBeNull();
  });
});

describe('tasks.bulkDelete', () => {
  it('moves every task to the trash in one transaction', () => {
    const { project } = setup();
    const a = svc.tasks.create({ projectId: project.id, title: 'A' });
    const b = svc.tasks.create({ projectId: project.id, title: 'B' });
    expect(() => svc.tasks.bulkDelete(project.id, { ids: [a.id, 'nope'] })).toThrow(NotFoundError);
    expect(svc.tasks.get(a.id)).not.toBeNull();
    expect(svc.tasks.bulkDelete(project.id, { ids: [a.id, b.id] }).changed).toEqual([a.id, b.id]);
    expect(svc.tasks.get(a.id)).toBeNull();
    expect(
      svc.tasks
        .trash(project.id)
        .tasks.map((t) => t.id)
        .sort(),
    ).toEqual([a.id, b.id].sort());
  });
});

describe('tasks.clone', () => {
  it('copies the task as a todo task with its subtasks, labels, milestone and dependencies, not its state', () => {
    const { project, agent, actor } = setup();
    svc.labels.create(project.id, { name: 'bug' });
    const m = svc.milestones.create(project.id, { name: 'v1' });
    const dep = svc.tasks.create({ projectId: project.id, title: 'Dep' });
    const src = svc.tasks.create({
      projectId: project.id,
      title: 'Src',
      description: 'desc',
      priority: 'p1',
      estimate: 'M',
      dueDate: '2026-10-20',
      labels: ['bug'],
      milestoneId: m.id,
      blockedBy: [dep.id],
      subtasks: ['one', { title: 'two', estimate: 'S', model: 'opus' }],
      agentId: agent.id,
    });
    svc.tasks.update(src.id, { notes: 'secret', summary: { changed: 'x' } });
    svc.subtasks.update(src.subtasks[0]!.id, { status: 'done' });
    const copy = svc.tasks.clone(src.id, {}, actor);
    expect(copy.id).not.toBe(src.id);
    expect(copy).toMatchObject({
      title: 'Copy: Src',
      description: 'desc',
      status: 'todo',
      priority: 'p1',
      estimate: 'M',
      dueDate: null,
      milestoneId: m.id,
      assignedAgentId: null,
      notes: null,
      summary: null,
      blockedBy: [dep.id],
    });
    expect(copy.labels.map((l) => l.name)).toEqual(['bug']);
    expect(copy.subtasks.map((s) => [s.title, s.status, s.estimate, s.model])).toEqual([
      ['one', 'todo', null, null],
      ['two', 'todo', 'S', 'opus'],
    ]);
    const created = copy.activity.find((a) => a.type === 'task.created');
    expect(created?.payload).toMatchObject({ clonedFrom: src.id });
    expect(created?.agentId).toBe(agent.id);
  });

  it('takes a title and a milestone override (null = none)', () => {
    const { project } = setup();
    const m = svc.milestones.create(project.id, { name: 'v1' });
    const src = svc.tasks.create({ projectId: project.id, title: 'Src', milestoneId: m.id });
    expect(svc.tasks.clone(src.id, { title: 'New', milestone: null })).toMatchObject({
      title: 'New',
      milestoneId: null,
    });
    expect(() => svc.tasks.clone('nope')).toThrow(NotFoundError);
  });

  it('does not copy the sprint: the copy starts in the backlog', () => {
    const { project } = setup();
    const s1 = insertSprint(project.id, 'sp1', 'S1', 'active');
    const src = svc.tasks.create({ projectId: project.id, title: 'Src', sprintId: s1 });
    expect(svc.tasks.clone(src.id).sprintId).toBeNull();
  });
});
