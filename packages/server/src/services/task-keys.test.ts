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

describe('task keys (CONTRACT "Task keys")', () => {
  it('derives a unique project key; an explicit key must be free (any case); a rename is recorded', () => {
    const awm = svc.projects.create({ name: 'AgentWorkingManager' });
    expect(awm.key).toBe('AWM');
    expect(awm).not.toHaveProperty('nextTaskNumber');
    expect(svc.projects.create({ name: 'Agent Web Monitor' }).key).toBe('AWM2');
    expect(svc.projects.create({ name: 'other', key: 'ORB' }).key).toBe('ORB');
    expect(() => svc.projects.create({ name: 'third', key: 'orb' })).toThrow(ConflictError);
    expect(() => svc.projects.update(awm.id, { key: 'ORB' })).toThrow(/Project key already exists: ORB/);
    expect(svc.projects.update(awm.id, { key: 'AWM' }).key).toBe('AWM'); // unchanged: no-op
    expect(svc.projects.update(awm.id, { key: 'BRD' }).key).toBe('BRD');
    const changed = svc.activity.listForProject(awm.id, 10).find((a) => a.type === 'project.updated');
    expect(changed?.payload).toEqual({ changed: ['key'] });
    expect(svc.projects.list().find((p) => p.id === awm.id)?.key).toBe('BRD');
    expect(svc.agents.register({ name: 'a', project: 'brand new' }).project.key).toBe('BN');
  });

  it('numbers tasks per project, never reuses a number, gives a clone a new one and keeps it on restore', () => {
    const p = svc.projects.create({ name: 'AgentWorkingManager' });
    const q = svc.projects.create({ name: 'Other' });
    const a = svc.tasks.create({ projectId: p.id, title: 'A' });
    const b = svc.tasks.create({ projectId: p.id, title: 'B' });
    expect([a.number, a.key, b.number, b.key]).toEqual([1, 'AWM-1', 2, 'AWM-2']);
    expect(svc.tasks.create({ projectId: q.id, title: 'Q' }).key).toBe('OTH-1');
    const created = svc.activity.listForTask(a.id, 10).find((x) => x.type === 'task.created');
    expect(created?.payload).toMatchObject({ key: 'AWM-1' });

    svc.tasks.delete(b.id);
    sqlite.prepare('DELETE FROM tasks WHERE id = ?').run(b.id); // purge
    expect(svc.tasks.create({ projectId: p.id, title: 'C' }).key).toBe('AWM-3');
    const clone = svc.tasks.clone(a.id);
    expect(clone.key).toBe('AWM-4');
    svc.tasks.delete(a.id);
    expect(svc.tasks.restore(a.id).key).toBe('AWM-1');

    const bulk = svc.tasks.createMany({ projectId: p.id, tasks: [{ title: 'D', key: 'd' }, { title: 'E' }] });
    expect(bulk.tasks.map((t) => [t.key, t.taskKey])).toEqual([
      ['d', 'AWM-5'],
      [undefined, 'AWM-6'],
    ]);
    expect(svc.tasks.list(p.id).map((t) => t.key)).toEqual(['AWM-1', 'AWM-3', 'AWM-4', 'AWM-5', 'AWM-6']);
  });

  it('lifts a counter that fell behind (a task an older server inserted) instead of reusing a number', () => {
    const p = svc.projects.create({ name: 'demo' });
    svc.tasks.create({ projectId: p.id, title: 'A' });
    sqlite.prepare('UPDATE tasks SET number = 7 WHERE project_id = ?').run(p.id);
    expect(svc.tasks.create({ projectId: p.id, title: 'B' }).number).toBe(8);
  });

  it('search: a task key (any case, optional #) is an exact hit first, in scope; every task-bound hit has taskKey', () => {
    const p = svc.projects.create({ name: 'AgentWorkingManager' });
    const q = svc.projects.create({ name: 'Other' });
    const a = svc.tasks.create({ projectId: p.id, title: 'Deploy proxy' });
    const b = svc.tasks.create({ projectId: p.id, title: 'Mentions AWM-1 in the title' });
    svc.tasks.create({ projectId: q.id, title: 'Other proxy' });
    const find = (query: string, projectId?: string) =>
      svc.search.search({ q: query, limit: 20, ...(projectId ? { projectId } : {}) }).results;
    for (const query of ['AWM-1', 'awm-1', '#AWM-1']) {
      expect(find(query)[0]).toMatchObject({ kind: 'task', id: a.id, taskKey: 'AWM-1', title: 'Deploy proxy' });
    }
    expect(find('AWM-1').filter((h) => h.id === b.id)).toHaveLength(1);
    expect(find('AWM-1', q.id).some((h) => h.id === a.id)).toBe(false);
    expect(find('AWM-99')[0]?.id).not.toBe(a.id);
    expect(
      find('proxy')
        .map((h) => h.taskKey)
        .sort(),
    ).toEqual(['AWM-1', 'OTH-1']);
  });

  it('resolveRef: an id, a key in any case, a deleted task; anything else unchanged', () => {
    const p = svc.projects.create({ name: 'AgentWorkingManager' });
    const a = svc.tasks.create({ projectId: p.id, title: 'A' });
    const b = svc.tasks.create({ projectId: p.id, title: 'B', blockedBy: [a.id] });
    expect(svc.tasks.resolveRef(a.id)).toBe(a.id);
    expect(svc.tasks.resolveRef('AWM-1')).toBe(a.id);
    expect(svc.tasks.resolveRef(' awm-2 ')).toBe(b.id);
    expect(svc.tasks.mustGet(b.id).blockedByTasks).toEqual([{ id: a.id, key: 'AWM-1', title: 'A', status: 'todo' }]);
    svc.tasks.delete(b.id);
    expect(svc.tasks.resolveRef('AWM-2')).toBe(b.id);
    expect(svc.tasks.resolveRef('AWM-99')).toBe('AWM-99');
    expect(svc.tasks.resolveRef('XYZ-1')).toBe('XYZ-1');
    expect(svc.tasks.resolveRef('nope')).toBe('nope');
    svc.projects.update(p.id, { key: 'NEW' });
    expect(svc.tasks.resolveRef('AWM-1')).toBe('AWM-1'); // no alias after a rename
    expect(svc.tasks.resolveRef('new-1')).toBe(a.id);
    expect(svc.tasks.mustGet(a.id).key).toBe('NEW-1');
  });

  it('parentId: create, update, bulk update, create_tasks and the parent filter accept a task key', () => {
    const p = svc.projects.create({ name: 'AgentWorkingManager' });
    const epic = svc.tasks.create({ projectId: p.id, title: 'Epic' }); // AWM-1
    const other = svc.tasks.create({ projectId: p.id, title: 'Other epic' }); // AWM-2
    const child = svc.tasks.create({ projectId: p.id, title: 'Child', parentId: 'awm-1' });
    expect(child.parentId).toBe(epic.id);
    const created = svc.activity.listForTask(child.id, 10).find((a) => a.type === 'task.created');
    expect(created?.payload).toMatchObject({ parentId: epic.id });

    expect(svc.tasks.update(child.id, { parentId: 'AWM-2' }).parentId).toBe(other.id);
    const moved = svc.activity.listForTask(child.id, 10).find((a) => a.type === 'task.updated');
    expect(moved?.payload).toMatchObject({ parentId: { from: epic.id, to: other.id } });
    expect(svc.tasks.update(child.id, { parentId: 'AWM-2' }).parentId).toBe(other.id); // unchanged: no-op
    svc.tasks.bulkUpdate(p.id, { ids: [child.id], patch: { parentId: 'AWM-1' } });
    expect(svc.tasks.mustGet(child.id).parentId).toBe(epic.id);
    expect(() => svc.tasks.update(epic.id, { parentId: 'AWM-1' })).toThrow(/cannot be its own parent/);
    expect(() => svc.tasks.update(child.id, { parentId: 'AWM-99' })).toThrow(/AWM-99/);

    // A batch key wins over an equal task key; otherwise the key resolves.
    const bulk = svc.tasks.createMany({
      projectId: p.id,
      tasks: [
        { title: 'Batch epic', key: 'AWM-2' },
        { title: 'Under batch epic', parentId: 'AWM-2' },
        { title: 'Under AWM-1', parentId: 'awm-1' },
      ],
    });
    const [batchEpic, underBatch, underEpic] = bulk.tasks.map((t) => svc.tasks.mustGet(t.id));
    expect(underBatch.parentId).toBe(batchEpic.id);
    expect(underEpic.parentId).toBe(epic.id);

    expect(
      svc.tasks
        .list(p.id, { parent: 'awm-1' })
        .map((t) => t.id)
        .sort(),
    ).toEqual([child.id, underEpic.id].sort());
    expect(
      svc.tasks
        .page(p.id, { parent: 'AWM-1', limit: 50 })
        .items.map((t) => t.id)
        .sort(),
    ).toEqual([child.id, underEpic.id].sort());
  });
});
