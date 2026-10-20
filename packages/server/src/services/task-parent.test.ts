import { MAX_TASK_DEPTH, type ServerEvent } from '@awm/shared';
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

const rawParent = (id: string) =>
  (sqlite.prepare('SELECT parent_id AS p FROM tasks WHERE id = ?').get(id) as { p: string | null } | undefined)?.p;
const deletedAt = (id: string) =>
  (sqlite.prepare('SELECT deleted_at AS d FROM tasks WHERE id = ?').get(id) as { d: string | null }).d;
const activityOf = (taskId: string, type: string) =>
  svc.activity
    .listForTask(taskId, 50)
    .filter((a) => a.type === type)
    .map((a) => a.payload);
const changedIds = () =>
  events.flatMap((e) => (e.type === 'task.changed' && 'taskId' in e && e.taskId ? [e.taskId] : []));

/** A chain of `n` tasks, each the child of the previous one; returns ids root first. */
const chain = (projectId: string, n: number, prefix = 'L'): string[] => {
  const ids: string[] = [];
  for (let i = 1; i <= n; i++) {
    ids.push(
      svc.tasks.create({ projectId, title: `${prefix}${i}`, ...(ids.length > 0 ? { parentId: ids.at(-1) } : {}) }).id,
    );
  }
  return ids;
};

describe('parent tasks: rules', () => {
  it('creates a child under a parent, records parentId in task.created, and sets / clears it by update', () => {
    const { project, actor } = setup();
    const epic = svc.tasks.create({ projectId: project.id, title: 'Epic' });
    const child = svc.tasks.create({ projectId: project.id, title: 'Child', parentId: epic.id }, actor);
    expect(child.parentId).toBe(epic.id);
    expect(activityOf(child.id, 'task.created')[0]).toMatchObject({ title: 'Child', parentId: epic.id });
    const other = svc.tasks.create({ projectId: project.id, title: 'Other' });
    expect(activityOf(other.id, 'task.created')[0]).not.toHaveProperty('parentId');

    const moved = svc.tasks.update(other.id, { parentId: epic.id }, actor);
    expect(moved.parentId).toBe(epic.id);
    expect(activityOf(other.id, 'task.updated')[0]).toEqual({
      changed: ['parentId'],
      parentId: { from: null, to: epic.id },
      before: { parentId: null },
    });
    const cleared = svc.tasks.update(other.id, { parentId: null }, actor);
    expect(cleared.parentId).toBeNull();
    expect(activityOf(other.id, 'task.updated')[0]).toEqual({
      changed: ['parentId'],
      parentId: { from: epic.id, to: null },
      before: { parentId: epic.id },
    });
    // Same value: no-op.
    svc.tasks.update(child.id, { parentId: epic.id });
    expect(activityOf(child.id, 'task.updated')).toEqual([]);
  });

  it('refuses itself, another project, an unknown or trashed parent', () => {
    const { project } = setup();
    const { project: other } = svc.agents.register({ name: 'bob', project: 'other' });
    const a = svc.tasks.create({ projectId: project.id, title: 'A' });
    const foreign = svc.tasks.create({ projectId: other.id, title: 'F' });
    const trashed = svc.tasks.create({ projectId: project.id, title: 'T' });
    svc.tasks.delete(trashed.id);

    expect(() => svc.tasks.update(a.id, { parentId: a.id })).toThrow(
      new ConflictError(`Task #${a.id} cannot be its own parent`),
    );
    expect(() => svc.tasks.update(a.id, { parentId: foreign.id })).toThrow(
      new ConflictError(`Task #${foreign.id} belongs to another project`),
    );
    expect(() => svc.tasks.create({ projectId: project.id, title: 'X', parentId: foreign.id })).toThrow(ConflictError);
    expect(() => svc.tasks.update(a.id, { parentId: 'nope' })).toThrow(new NotFoundError('Task', 'nope'));
    let err: unknown;
    try {
      svc.tasks.create({ projectId: project.id, title: 'Y', parentId: trashed.id });
    } catch (e) {
      err = e;
    }
    expect(err).toBeInstanceOf(NotFoundError);
    expect((err as Error).message).toContain('restore');
    // Nothing was written by the failing create.
    expect(svc.tasks.list(project.id).map((t) => t.title)).toEqual(['A']);
  });

  it('refuses cycles with the path, walking trashed rows too', () => {
    const { project } = setup();
    const [a, b, c] = chain(project.id, 3);
    expect(() => svc.tasks.update(a, { parentId: b })).toThrow(
      new ConflictError(`Parent cycle: #${a} -> #${b} -> #${a}`),
    );
    expect(() => svc.tasks.update(a, { parentId: c })).toThrow(
      new ConflictError(`Parent cycle: #${a} -> #${c} -> #${b} -> #${a}`),
    );
    // B trashed alone (with C), C restored alone: C's raw parent B is still walked.
    svc.tasks.delete(b);
    svc.tasks.restore(c);
    expect(svc.tasks.mustGet(c).parentId).toBeNull();
    sqlite.prepare('UPDATE tasks SET deleted_at = NULL WHERE id = ?').run(b); // keep the raw chain, make it live again
    expect(() => svc.tasks.update(a, { parentId: c })).toThrow(/Parent cycle/);
    expect(rawParent(a)).toBeNull();
  });

  it(`nests at most ${MAX_TASK_DEPTH} levels, counting the moved subtree`, () => {
    const { project } = setup();
    const ids = chain(project.id, MAX_TASK_DEPTH);
    expect(svc.tasks.mustGet(ids.at(-1)!).ancestors.map((t) => t.id)).toEqual(ids.slice(0, -1));
    const message = `Tasks nest at most ${MAX_TASK_DEPTH} levels`;
    expect(() => svc.tasks.create({ projectId: project.id, title: 'deep', parentId: ids.at(-1) })).toThrow(
      new ConflictError(message),
    );
    // A 2-level subtree under the level-4 task would make 6 levels; under level 3 it fits.
    const [top, sub] = chain(project.id, 2, 'S');
    expect(() => svc.tasks.update(top, { parentId: ids[3] })).toThrow(new ConflictError(message));
    expect(svc.tasks.update(top, { parentId: ids[2] }).parentId).toBe(ids[2]);
    expect(svc.tasks.mustGet(sub).ancestors.map((t) => t.id)).toEqual([...ids.slice(0, 3), top]);
  });
});

describe('parent tasks: list, detail, index', () => {
  it('counts live children (archived as done, trashed excluded) and lists ancestors / children', () => {
    const { project } = setup();
    const epic = svc.tasks.create({ projectId: project.id, title: 'Epic' });
    const c1 = svc.tasks.create({ projectId: project.id, title: 'c1', parentId: epic.id });
    const c2 = svc.tasks.create({ projectId: project.id, title: 'c2', parentId: epic.id, status: 'done' });
    const c3 = svc.tasks.create({ projectId: project.id, title: 'c3', parentId: epic.id, status: 'done' });
    const c4 = svc.tasks.create({ projectId: project.id, title: 'c4', parentId: epic.id });
    const grand = svc.tasks.create({ projectId: project.id, title: 'g', parentId: c1.id });
    svc.tasks.update(c3.id, { archived: true });
    svc.tasks.delete(c4.id);

    const listed = svc.tasks.list(project.id, { includeArchived: true });
    const byId = new Map(listed.map((t) => [t.id, t]));
    expect(byId.get(epic.id)!.childCounts).toEqual({ total: 3, done: 2 });
    expect(byId.get(c1.id)!.childCounts).toEqual({ total: 1, done: 0 });
    expect(byId.get(c2.id)!.childCounts).toEqual({ total: 0, done: 0 });
    expect(byId.get(c1.id)!.parentId).toBe(epic.id);

    const detail = svc.tasks.mustGet(epic.id);
    expect(detail.childCounts).toEqual({ total: 3, done: 2 });
    expect(detail.ancestors).toEqual([]);
    expect(detail.children.map((t) => t.title)).toEqual(['c1', 'c2', 'c3']);
    expect(svc.tasks.mustGet(grand.id).ancestors).toEqual([
      { id: epic.id, title: 'Epic', status: 'todo' },
      { id: c1.id, title: 'c1', status: 'todo' },
    ]);
    expect(svc.tasks.openChildren(epic.id).map((t) => t.id)).toEqual([c1.id]);

    const index = svc.tasks.index(project.id);
    expect(index.tasks.find((t) => t.id === grand.id)!.parentId).toBe(c1.id);
    expect(index.tasks.find((t) => t.id === epic.id)!.parentId).toBeNull();
  });

  it('shows no parent while the parent is in the trash, and the parent again after its restore', () => {
    const { project } = setup();
    const epic = svc.tasks.create({ projectId: project.id, title: 'Epic' });
    const child = svc.tasks.create({ projectId: project.id, title: 'Child', parentId: epic.id });
    svc.tasks.delete(epic.id);
    svc.tasks.restore(child.id);
    expect(svc.tasks.mustGet(child.id).parentId).toBeNull();
    expect(svc.tasks.mustGet(child.id).ancestors).toEqual([]);
    expect(svc.tasks.index(project.id).tasks.find((t) => t.id === child.id)!.parentId).toBeNull();
    expect(rawParent(child.id)).toBe(epic.id);
    svc.tasks.restore(epic.id);
    expect(svc.tasks.mustGet(child.id).parentId).toBe(epic.id);
    expect(svc.tasks.mustGet(epic.id).children.map((t) => t.id)).toEqual([child.id]);
  });

  it('purge of a parent clears parent_id of its (restored) children', () => {
    const { project } = setup();
    const epic = svc.tasks.create({ projectId: project.id, title: 'Epic' });
    const child = svc.tasks.create({ projectId: project.id, title: 'Child', parentId: epic.id });
    svc.tasks.delete(epic.id);
    svc.tasks.restore(child.id);
    svc.trash.purge({ projectId: project.id });
    expect(rawParent(epic.id)).toBeUndefined();
    expect(rawParent(child.id)).toBeNull();
  });

  it('clone copies the parent (a sibling) but not the children', () => {
    const { project } = setup();
    const epic = svc.tasks.create({ projectId: project.id, title: 'Epic' });
    const child = svc.tasks.create({ projectId: project.id, title: 'Child', parentId: epic.id });
    svc.tasks.create({ projectId: project.id, title: 'Grand', parentId: child.id });
    const copy = svc.tasks.clone(child.id);
    expect(copy.parentId).toBe(epic.id);
    expect(copy.children).toEqual([]);
    expect(activityOf(copy.id, 'task.created')[0]).toMatchObject({ parentId: epic.id, clonedFrom: child.id });
    expect(svc.tasks.clone(epic.id).parentId).toBeNull();
  });
});

describe('parent tasks: trash cascade', () => {
  it('trashes all live descendants with one stamp and restores them with the task', () => {
    const { project, actor } = setup();
    const [a, b, c] = chain(project.id, 3);
    const b2 = svc.tasks.create({ projectId: project.id, title: 'b2', parentId: a }).id;
    events.length = 0;
    svc.tasks.delete(a, actor);
    const stamp = deletedAt(a);
    expect(stamp).not.toBeNull();
    expect([b, c, b2].map(deletedAt)).toEqual([stamp, stamp, stamp]);
    expect(activityOf(a, 'task.deleted')).toEqual([{ title: 'L1' }]);
    expect(activityOf(b, 'task.deleted')).toEqual([{ title: 'L2', cascadeFrom: a }]);
    expect(activityOf(c, 'task.deleted')).toEqual([{ title: 'L3', cascadeFrom: a }]);
    expect(changedIds()).toEqual(expect.arrayContaining([a, b, c, b2]));
    expect(svc.tasks.list(project.id)).toEqual([]);

    events.length = 0;
    svc.tasks.restore(a, actor);
    expect([a, b, c, b2].map(deletedAt)).toEqual([null, null, null, null]);
    expect(activityOf(c, 'task.restored')).toEqual([{ title: 'L3', cascadeFrom: a }]);
    expect(activityOf(a, 'task.restored')).toEqual([{ title: 'L1' }]);
    expect(changedIds()).toEqual(expect.arrayContaining([a, b, c, b2]));
    expect(svc.tasks.mustGet(c).ancestors.map((t) => t.id)).toEqual([a, b]);
  });

  it('restore leaves a descendant trashed on its own before (and its subtree) in the trash', () => {
    const { project } = setup();
    const [a, b, c] = chain(project.id, 3);
    const b2 = svc.tasks.create({ projectId: project.id, title: 'b2', parentId: a }).id;
    svc.tasks.delete(b); // b and c, on their own
    sqlite.prepare("UPDATE tasks SET deleted_at = '2000-01-01T00:00:00.000Z' WHERE id IN (?, ?)").run(b, c);
    svc.tasks.delete(a); // a and b2 (b is already in the trash)
    expect(activityOf(b, 'task.deleted')).toHaveLength(1);
    svc.tasks.restore(a);
    expect(deletedAt(a)).toBeNull();
    expect(deletedAt(b2)).toBeNull();
    expect(deletedAt(b)).not.toBeNull();
    expect(deletedAt(c)).not.toBeNull();
    // Restoring b brings its own cascade (c) back.
    svc.tasks.restore(b);
    expect(deletedAt(c)).toBeNull();
    expect(svc.tasks.mustGet(a).childCounts).toEqual({ total: 2, done: 0 });
  });

  it('bulk delete skips a target already trashed by an earlier target', () => {
    const { project } = setup();
    const [a, b, c] = chain(project.id, 3);
    const lone = svc.tasks.create({ projectId: project.id, title: 'lone' }).id;
    const result = svc.tasks.bulkDelete(project.id, { ids: [a, c, lone] });
    expect(result.changed).toEqual([a, c, lone]);
    expect([a, b, c, lone].every((id) => deletedAt(id) !== null)).toBe(true);
    expect(activityOf(c, 'task.deleted')).toEqual([{ title: 'L3', cascadeFrom: a }]);
  });
});

describe('parent tasks: events and bulk create', () => {
  it('emits task.changed for the parent on child create, status / title change, move, trash and restore', () => {
    const { project } = setup();
    const epic = svc.tasks.create({ projectId: project.id, title: 'Epic' });
    const other = svc.tasks.create({ projectId: project.id, title: 'Other' });
    events.length = 0;
    const child = svc.tasks.create({ projectId: project.id, title: 'Child', parentId: epic.id });
    expect(changedIds()).toContain(epic.id);

    events.length = 0;
    svc.tasks.update(child.id, { status: 'in_progress' });
    expect(changedIds()).toContain(epic.id);
    events.length = 0;
    svc.tasks.update(child.id, { description: 'x' });
    expect(changedIds()).not.toContain(epic.id);
    events.length = 0;
    svc.tasks.update(child.id, { title: 'Child 2' });
    expect(changedIds()).toContain(epic.id);

    events.length = 0;
    svc.tasks.update(child.id, { parentId: other.id });
    expect(changedIds()).toEqual(expect.arrayContaining([epic.id, other.id]));

    events.length = 0;
    svc.tasks.delete(child.id);
    expect(changedIds()).toContain(other.id);
    events.length = 0;
    svc.tasks.restore(child.id);
    expect(changedIds()).toContain(other.id);
  });

  it('createMany resolves parentId keys (earlier and later items) and rolls back a cyclic batch', () => {
    const { project } = setup();
    const existing = svc.tasks.create({ projectId: project.id, title: 'Existing' });
    const res = svc.tasks.createMany({
      projectId: project.id,
      tasks: [
        { key: 'child', title: 'Child', parentId: 'epic' },
        { key: 'epic', title: 'Epic', parentId: existing.id },
        { title: 'Second', parentId: 'epic' },
      ],
    });
    const [child, epic, second] = res.tasks.map((t) => t.id);
    expect(svc.tasks.mustGet(epic).parentId).toBe(existing.id);
    expect(svc.tasks.mustGet(epic).children.map((t) => t.id)).toEqual([child, second]);
    expect(svc.tasks.mustGet(child).ancestors.map((t) => t.id)).toEqual([existing.id, epic]);
    expect(activityOf(child, 'task.created')[0]).not.toHaveProperty('parentId');

    const before = svc.tasks.list(project.id).length;
    expect(() =>
      svc.tasks.createMany({
        projectId: project.id,
        tasks: [
          { key: 'x', title: 'X', parentId: 'y' },
          { key: 'y', title: 'Y', parentId: 'x' },
        ],
      }),
    ).toThrow(/Parent cycle/);
    expect(svc.tasks.list(project.id)).toHaveLength(before);
  });
});
