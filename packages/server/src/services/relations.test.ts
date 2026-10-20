import {
  LinkTasksInput,
  LinkTasksResultSchema,
  MAX_RELATIONS_PER_TASK,
  type ServerEvent,
  TaskDetailSchema,
} from '@awm/shared';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { openDb } from '../db/index.js';
import { ConflictError, DELETED_TASK_HINT, NotFoundError } from '../errors.js';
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
  const mk = (title: string) => svc.tasks.create({ projectId: project.id, title });
  const [a, b, c] = [mk('A'), mk('B'), mk('C')];
  events.length = 0;
  return { agent, project, a, b, c, mk, actor: { agentId: agent.id } };
};
const link = (taskId: string, input: unknown, actor?: { agentId: string }) =>
  svc.relations.link(taskId, LinkTasksInput.parse(input), actor);
const sides = (taskId: string) => svc.tasks.mustGet(taskId).relations.map((r) => [r.id, r.relation]);
const relationActivity = (taskId: string) =>
  svc.activity
    .listForTask(taskId, 50)
    .filter((x) => x.type === 'task.relations_changed')
    .map((x) => x.payload);
const backdate = (taskId: string) =>
  sqlite.prepare("UPDATE tasks SET updated_at = '2000-01-01T00:00:00.000Z' WHERE id = ?").run(taskId);

describe('relations service: link', () => {
  it('relates is symmetric, duplicates is directed; both ends see it, in side order', () => {
    const { a, b, c, mk } = setup();
    const d = mk('D');
    const res = link(a.id, { kind: 'relates', targets: [b.id, c.id, b.id] });
    expect(LinkTasksResultSchema.parse(res)).toEqual(res);
    expect(res).toMatchObject({ taskId: a.id, added: 2, removed: 0, closed: false });
    expect(res.relations.map((r) => [r.id, r.title, r.relation])).toEqual([
      [b.id, 'B', 'relates'],
      [c.id, 'C', 'relates'],
    ]);
    // The task key comes along (the task page's Related row shows it instead of the title).
    expect(res.relations.map((r) => r.key)).toEqual([svc.tasks.mustGet(b.id).key, svc.tasks.mustGet(c.id).key]);
    expect(res.relations[0]!.key).toMatch(/^[A-Z0-9]+-\d+$/);
    link(d.id, { kind: 'duplicates', targets: [a.id] });
    link(a.id, { kind: 'duplicates', targets: [mk('E').id] });
    const detail = svc.tasks.mustGet(a.id);
    expect(TaskDetailSchema.parse(detail).relations).toEqual(detail.relations);
    expect(detail.relations.map((r) => r.relation)).toEqual(['relates', 'relates', 'duplicates', 'duplicatedBy']);
    expect(sides(b.id)).toEqual([[a.id, 'relates']]);
    expect(sides(d.id)).toEqual([[a.id, 'duplicates']]);
    // Relations never gate: no blockedBy, still ready.
    expect(svc.tasks.mustGet(d.id)).toMatchObject({ blockedBy: [], isReady: true });
  });

  it('records the row on the task and a mirror row on each target, bumps updatedAt and emits task.changed for both ends', () => {
    const { a, b, actor, project } = setup();
    backdate(a.id);
    backdate(b.id);
    link(a.id, { kind: 'duplicates', targets: [b.id] }, actor);
    expect(relationActivity(a.id)).toEqual([
      { added: [{ taskId: b.id, title: 'B', relation: 'duplicates' }], removed: [] },
    ]);
    expect(relationActivity(b.id)).toEqual([
      { added: [{ taskId: a.id, title: 'A', relation: 'duplicatedBy' }], removed: [], mirror: true },
    ]);
    const rows = svc.activity.listForTask(b.id, 5).filter((x) => x.type === 'task.relations_changed');
    expect(rows[0]!.agentId).toBe(actor.agentId);
    expect(svc.tasks.mustGet(a.id).updatedAt > '2001').toBe(true);
    expect(svc.tasks.mustGet(b.id).updatedAt > '2001').toBe(true);
    expect(events).toContainEqual({ type: 'task.changed', projectId: project.id, taskId: a.id, status: 'todo' });
    expect(events).toContainEqual({ type: 'task.changed', projectId: project.id, taskId: b.id, status: 'todo' });
    expect(events.filter((e) => e.type === 'activity.added')).toHaveLength(2);
  });

  it('an identical relation is a no-op (relates from either side), writing nothing', () => {
    const { a, b } = setup();
    link(a.id, { kind: 'relates', targets: [b.id] });
    events.length = 0;
    expect(link(b.id, { kind: 'relates', targets: [a.id] })).toMatchObject({ added: 0, relations: [{ id: a.id }] });
    expect(link(a.id, { kind: 'relates', targets: [b.id] }).added).toBe(0);
    expect(events).toEqual([]);
    expect(relationActivity(a.id)).toHaveLength(1);
  });

  it('404 for unknown and deleted tasks, 409 for self and another project', () => {
    const { a, b, c } = setup();
    const other = svc.projects.create({ name: 'other' });
    const foreign = svc.tasks.create({ projectId: other.id, title: 'X' });
    svc.tasks.delete(c.id);
    expect(() => link('nope', { kind: 'relates', targets: [b.id] })).toThrow(new NotFoundError('Task', 'nope'));
    expect(() => link(a.id, { kind: 'relates', targets: ['nope'] })).toThrow(new NotFoundError('Task', 'nope'));
    expect(() => link(a.id, { kind: 'relates', targets: [c.id] })).toThrow(
      new NotFoundError('Task', c.id, DELETED_TASK_HINT),
    );
    expect(() => link(c.id, { kind: 'relates', targets: [a.id] })).toThrow(
      new NotFoundError('Task', c.id, DELETED_TASK_HINT),
    );
    expect(() => link(a.id, { kind: 'relates', targets: [a.id] })).toThrow(
      new ConflictError(`Task #${a.id} cannot be related to itself`),
    );
    expect(() => link(a.id, { kind: 'relates', targets: [b.id, foreign.id] })).toThrow(
      new ConflictError(`Task #${foreign.id} belongs to another project`),
    );
    // Nothing written by the failed calls (b came before the foreign target).
    expect(sides(a.id)).toEqual([]);
  });

  it('409 for a pair already related with another kind or direction', () => {
    const { a, b, c } = setup();
    link(a.id, { kind: 'relates', targets: [b.id] });
    expect(() => link(a.id, { kind: 'duplicates', targets: [b.id] })).toThrow(
      new ConflictError(`#${a.id} and #${b.id} are already related (#${a.id} relates to #${b.id}); unlink_tasks first`),
    );
    link(c.id, { kind: 'duplicates', targets: [a.id] });
    expect(() => link(a.id, { kind: 'duplicates', targets: [c.id] })).toThrow(
      new ConflictError(
        `#${a.id} and #${c.id} are already related (#${a.id} is duplicated by #${c.id}); unlink_tasks first`,
      ),
    );
    expect(() => link(c.id, { kind: 'relates', targets: [a.id] })).toThrow(
      new ConflictError(`#${c.id} and #${a.id} are already related (#${c.id} duplicates #${a.id}); unlink_tasks first`),
    );
  });

  it('duplicates: one original per task, no cycles (hidden rows included)', () => {
    const { a, b, c, mk } = setup();
    link(a.id, { kind: 'duplicates', targets: [b.id] });
    expect(() => link(a.id, { kind: 'duplicates', targets: [c.id] })).toThrow(
      new ConflictError(`Task #${a.id} is already a duplicate of #${b.id}`),
    );
    link(b.id, { kind: 'duplicates', targets: [c.id] });
    expect(() => link(c.id, { kind: 'duplicates', targets: [a.id] })).toThrow(
      new ConflictError(`Duplicate cycle: #${c.id} -> #${a.id} -> #${b.id} -> #${c.id}`),
    );
    // A trashed middle link still counts.
    const d = mk('D');
    svc.tasks.delete(b.id);
    expect(() => link(c.id, { kind: 'duplicates', targets: [a.id] })).toThrow(/Duplicate cycle/);
    expect(link(c.id, { kind: 'duplicates', targets: [d.id] }).added).toBe(1);
    expect(LinkTasksInput.safeParse({ kind: 'duplicates', targets: [a.id, b.id] }).success).toBe(false);
    expect(LinkTasksInput.safeParse({ kind: 'relates', targets: [a.id], close: true }).success).toBe(false);
  });

  it(`409 when an end would have more than ${MAX_RELATIONS_PER_TASK} relations`, () => {
    const { a, mk } = setup();
    const many = Array.from({ length: MAX_RELATIONS_PER_TASK }, (_, i) => mk(`T${i}`).id);
    for (let i = 0; i < many.length; i += 20) link(a.id, { kind: 'relates', targets: many.slice(i, i + 20) });
    expect(svc.tasks.mustGet(a.id).relations).toHaveLength(MAX_RELATIONS_PER_TASK);
    const extra = mk('extra');
    expect(() => link(extra.id, { kind: 'relates', targets: [a.id] })).toThrow(
      new ConflictError(`Task #${a.id} can have at most ${MAX_RELATIONS_PER_TASK} relations`),
    );
  });

  it('close: true sets the duplicate to done; an already done task is not closed again', () => {
    const { a, b, c } = setup();
    const res = link(a.id, { kind: 'duplicates', targets: [b.id], close: true });
    expect(res).toMatchObject({ added: 1, closed: true });
    expect(svc.tasks.mustGet(a.id).status).toBe('done');
    expect(svc.activity.listForTask(a.id, 10).some((x) => x.type === 'task.status_changed')).toBe(true);
    svc.tasks.update(c.id, { status: 'done' });
    expect(link(c.id, { kind: 'duplicates', targets: [b.id], close: true })).toMatchObject({ added: 1, closed: false });
  });

  it('close: true by an agent in a review-gated project fails and rolls the link back', () => {
    const { a, b, project, actor } = setup();
    svc.projects.update(project.id, { reviewRequired: true });
    expect(() => link(a.id, { kind: 'duplicates', targets: [b.id], close: true }, actor)).toThrow(ConflictError);
    expect(sides(a.id)).toEqual([]);
    expect(relationActivity(a.id)).toEqual([]);
    expect(svc.tasks.mustGet(a.id).status).toBe('todo');
    // The UI may close it.
    expect(link(a.id, { kind: 'duplicates', targets: [b.id], close: true }).closed).toBe(true);
  });
});

describe('relations service: unlink, trash, clone, project list', () => {
  it('unlinks in either direction; a target without a relation is skipped; nothing changed writes nothing', () => {
    const { a, b, c } = setup();
    link(a.id, { kind: 'duplicates', targets: [b.id] });
    link(c.id, { kind: 'relates', targets: [a.id] });
    events.length = 0;
    const res = svc.relations.unlink(b.id, { targets: [a.id, c.id, b.id] });
    expect(res).toMatchObject({ taskId: b.id, relations: [], added: 0, removed: 1, closed: false });
    expect(relationActivity(b.id)[0]).toEqual({
      added: [],
      removed: [{ taskId: a.id, title: 'A', relation: 'duplicatedBy' }],
    });
    expect(relationActivity(a.id)[0]).toEqual({
      added: [],
      removed: [{ taskId: b.id, title: 'B', relation: 'duplicates' }],
      mirror: true,
    });
    expect(sides(a.id)).toEqual([[c.id, 'relates']]);
    events.length = 0;
    expect(svc.relations.unlink(b.id, { targets: [c.id] }).removed).toBe(0);
    expect(events).toEqual([]);
    expect(() => svc.relations.unlink(b.id, { targets: ['nope'] })).toThrow(NotFoundError);
  });

  it('a trashed task hides its relations until restored; purge cascades', () => {
    const { a, b, c, project } = setup();
    link(a.id, { kind: 'relates', targets: [b.id, c.id] });
    svc.tasks.delete(b.id);
    expect(sides(a.id)).toEqual([[c.id, 'relates']]);
    expect(svc.relations.forProject(project.id).map((e) => e.relatedTaskId)).toEqual([c.id]);
    svc.tasks.restore(b.id);
    expect(sides(a.id)).toEqual([
      [b.id, 'relates'],
      [c.id, 'relates'],
    ]);
    svc.tasks.delete(b.id);
    svc.trash.purge({ projectId: project.id });
    expect(sqlite.prepare('SELECT COUNT(*) AS n FROM task_relations').get()).toEqual({ n: 1 });
  });

  it('clone copies no relations', () => {
    const { a, b } = setup();
    link(a.id, { kind: 'relates', targets: [b.id] });
    expect(svc.tasks.clone(a.id).relations).toEqual([]);
    expect(sides(b.id)).toEqual([[a.id, 'relates']]);
  });

  it('forProject lists edges between live tasks, oldest first; 404 for an unknown project', () => {
    const { a, b, c, project } = setup();
    link(a.id, { kind: 'relates', targets: [b.id] });
    link(c.id, { kind: 'duplicates', targets: [a.id] });
    expect(svc.relations.forProject(project.id).map((e) => [e.taskId, e.relatedTaskId, e.kind])).toEqual([
      [a.id, b.id, 'relates'],
      [c.id, a.id, 'duplicates'],
    ]);
    expect(() => svc.relations.forProject('nope')).toThrow(NotFoundError);
  });
});
