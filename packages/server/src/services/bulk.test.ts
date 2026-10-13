import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { ServerEvent } from '@awm/shared';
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
    expect(() => svc.tasks.bulkUpdate(project.id, { ids: [done.id, open.id], patch: { archived: true } })).toThrow(ConflictError);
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
    expect(() => svc.tasks.bulkUpdate(project.id, { ids: [a.id, 'nope'], patch: { priority: 'p0' } })).toThrow(NotFoundError);
    expect(() => svc.tasks.bulkUpdate(project.id, { ids: [a.id, x.id], patch: { priority: 'p0' } })).toThrow(ConflictError);
    expect(svc.tasks.mustGet(a.id).priority).toBe('p2');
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
    expect(svc.tasks.trash(project.id).tasks.map((t) => t.id).sort()).toEqual([a.id, b.id].sort());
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
    expect(svc.tasks.clone(src.id, { title: 'New', milestone: null })).toMatchObject({ title: 'New', milestoneId: null });
    expect(() => svc.tasks.clone('nope')).toThrow(NotFoundError);
  });
});
