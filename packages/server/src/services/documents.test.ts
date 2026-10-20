import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { DOCUMENT_VERSIONS_KEPT, type ServerEvent } from '@awm/shared';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { openDb } from '../db/index.js';
import { NotFoundError } from '../errors.js';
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
  const task = svc.tasks.create({ projectId: project.id, title: 'T', subtasks: ['a', 'b'] });
  events.length = 0;
  return { agent, project, task, actor: { agentId: agent.id } };
};
const rows = (table: string) => sqlite.prepare(`SELECT COUNT(*) FROM ${table}`).pluck().get();

describe('documents service', () => {
  it('first attach writes version 1 (size in UTF-8 bytes), records document.attached and emits task.changed', () => {
    const { project, task, actor } = setup();
    const before = svc.tasks.get(task.id)!.updatedAt;
    const meta = svc.documents.attach(task.id, { name: 'spec.md', content: '# Spec ł' }, actor);
    expect(meta).toMatchObject({
      taskId: task.id,
      subtaskId: null,
      name: 'spec.md',
      size: 9,
      version: 1,
      agentName: 'alice',
      unchanged: false,
    });
    expect(meta).not.toHaveProperty('content');
    expect(svc.activity.listForTask(task.id, 1)[0]).toMatchObject({
      type: 'document.attached',
      agentName: 'alice',
      payload: { documentId: meta.id, name: 'spec.md', size: 9, version: 1, subtaskId: null },
    });
    expect(events).toContainEqual({ type: 'task.changed', projectId: project.id, taskId: task.id, status: 'todo' });
    const detail = svc.tasks.get(task.id)!;
    expect(detail.updatedAt >= before).toBe(true);
    expect(detail.documents).toEqual([expect.objectContaining({ id: meta.id, name: 'spec.md', version: 1 })]);
    expect(detail.documents[0]).not.toHaveProperty('content');
  });

  it('re-attaching changed content makes a new version; identical content is unchanged (no write, no activity, no event)', () => {
    const { task, actor } = setup();
    const v1 = svc.documents.attach(task.id, { name: 'spec.md', content: 'one' }, actor);
    const v2 = svc.documents.attach(task.id, { name: 'spec.md', content: 'two' });
    expect(v2).toMatchObject({ id: v1.id, version: 2, agentId: null, unchanged: false });
    const activityBefore = svc.activity.listForTask(task.id, 50).length;
    events.length = 0;
    expect(svc.documents.attach(task.id, { name: 'spec.md', content: 'two' })).toMatchObject({
      id: v1.id,
      version: 2,
      unchanged: true,
    });
    expect(svc.activity.listForTask(task.id, 50)).toHaveLength(activityBefore);
    expect(events).toEqual([]);
    expect(svc.documents.get(v1.id)).toMatchObject({ version: 2, content: 'two' });
    expect(svc.documents.get(v1.id, 1)).toMatchObject({ version: 1, content: 'one', agentName: 'alice' });
    expect(svc.documents.versions(v1.id).map((v) => [v.version, v.agentName])).toEqual([
      [2, null],
      [1, 'alice'],
    ]);
  });

  it(`keeps the newest ${DOCUMENT_VERSIONS_KEPT} previous versions`, () => {
    const { task } = setup();
    let id = '';
    for (let i = 1; i <= DOCUMENT_VERSIONS_KEPT + 3; i++)
      id = svc.documents.attach(task.id, { name: 'log.md', content: `v${i}` }).id;
    expect(rows('document_versions')).toBe(DOCUMENT_VERSIONS_KEPT);
    const versions = svc.documents.versions(id).map((v) => v.version);
    expect(versions).toHaveLength(DOCUMENT_VERSIONS_KEPT + 1);
    expect(versions[0]).toBe(DOCUMENT_VERSIONS_KEPT + 3);
    expect(versions.at(-1)).toBe(3);
    expect(() => svc.documents.get(id, 2)).toThrow(/^Document version not found/);
    expect(svc.documents.get(id, 3).content).toBe('v3');
  });

  it('the same name on the task and on a subtask are different documents; task-level ones list first', () => {
    const { task } = setup();
    const [a, b] = task.subtasks;
    svc.documents.attach(task.id, { name: 'z.md', content: 'sub b', subtaskId: b!.id });
    svc.documents.attach(task.id, { name: 'spec.md', content: 'task' });
    svc.documents.attach(task.id, { name: 'spec.md', content: 'sub a', subtaskId: a!.id });
    svc.documents.attach(task.id, { name: 'a.md', content: 'task a' });
    const all = svc.documents.list(task.id);
    expect(all.slice(0, 2).map((d) => [d.subtaskId, d.name])).toEqual([
      [null, 'a.md'],
      [null, 'spec.md'],
    ]);
    expect(
      all
        .slice(2)
        .map((d) => d.subtaskId)
        .sort(),
    ).toEqual([a!.id, b!.id].sort());
    expect(svc.documents.list(task.id, a!.id).map((d) => [d.name, d.version])).toEqual([['spec.md', 1]]);
  });

  it('NotFound for a foreign subtask and a deleted task; done and archived tasks accept documents', () => {
    const { project, task } = setup();
    const other = svc.tasks.create({ projectId: project.id, title: 'Other', subtasks: ['x'] });
    expect(() =>
      svc.documents.attach(task.id, { name: 'a.md', content: 'x', subtaskId: other.subtasks[0]!.id }),
    ).toThrow(/^Subtask not found/);
    svc.tasks.update(task.id, { status: 'done', archived: true });
    expect(svc.documents.attach(task.id, { name: 'handoff.md', content: 'done' }).version).toBe(1);
    svc.tasks.delete(other.id);
    expect(() => svc.documents.attach(other.id, { name: 'a.md', content: 'x' })).toThrow(
      /^Task not found: .* \(deleted; restore_task to undo\)$/,
    );
    expect(() => svc.documents.list(other.id)).toThrow(NotFoundError);
    expect(() => svc.documents.get('nope')).toThrow(/^Document not found: nope$/);
  });

  it('a trashed subtask or deleted task hides its documents; restore shows them again', () => {
    const { task } = setup();
    const sub = task.subtasks[0]!;
    const own = svc.documents.attach(task.id, { name: 'spec.md', content: 'x' });
    const step = svc.documents.attach(task.id, { name: 'step.md', content: 'y', subtaskId: sub.id });
    svc.subtasks.delete(sub.id);
    expect(svc.documents.list(task.id).map((d) => d.id)).toEqual([own.id]);
    expect(svc.tasks.get(task.id)!.documents.map((d) => d.id)).toEqual([own.id]);
    expect(() => svc.documents.get(step.id)).toThrow(NotFoundError);
    svc.subtasks.restore(sub.id);
    expect(svc.documents.list(task.id)).toHaveLength(2);
    svc.tasks.delete(task.id);
    expect(() => svc.documents.get(own.id)).toThrow(/^Document not found/);
    expect(svc.tasks.get(task.id, { includeDeleted: true })!.documents).toHaveLength(2);
    svc.tasks.restore(task.id);
    expect(svc.documents.get(own.id).content).toBe('x');
  });

  it('delete removes the document and its versions and records document.deleted', () => {
    const { project, task, actor } = setup();
    const d = svc.documents.attach(task.id, { name: 'spec.md', content: 'one' });
    svc.documents.attach(task.id, { name: 'spec.md', content: 'two' });
    events.length = 0;
    svc.documents.delete(d.id, actor);
    expect(rows('task_documents')).toBe(0);
    expect(rows('document_versions')).toBe(0);
    expect(svc.activity.listForTask(task.id, 1)[0]).toMatchObject({
      type: 'document.deleted',
      agentName: 'alice',
      payload: { documentId: d.id, name: 'spec.md', subtaskId: null },
    });
    expect(events).toContainEqual({ type: 'task.changed', projectId: project.id, taskId: task.id, status: 'todo' });
    expect(() => svc.documents.get(d.id)).toThrow(NotFoundError);
    expect(() => svc.documents.delete(d.id)).toThrow(NotFoundError);
  });

  it('awm purge removes the documents and versions of purged tasks', () => {
    const { task } = setup();
    svc.documents.attach(task.id, { name: 'spec.md', content: 'one' });
    svc.documents.attach(task.id, { name: 'spec.md', content: 'two' });
    svc.tasks.delete(task.id);
    svc.trash.purge({});
    expect(rows('task_documents')).toBe(0);
    expect(rows('document_versions')).toBe(0);
  });

  it('two connections attaching the same name serialize into versions (IMMEDIATE transaction)', () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'awm-docs-'));
    try {
      const file = path.join(dir, 'awm.db');
      const a = openDb(file);
      const b = openDb(file);
      const sa = createServices(a.db, new EventBus());
      const sb = createServices(b.db, new EventBus());
      const { project } = sa.agents.register({ name: 'x', project: 'p' });
      const t = sa.tasks.create({ projectId: project.id, title: 'T' });
      const first = sa.documents.attach(t.id, { name: 'spec.md', content: 'from a' });
      const second = sb.documents.attach(t.id, { name: 'spec.md', content: 'from b' });
      expect([first.version, second.version]).toEqual([1, 2]);
      expect(second.id).toBe(first.id);
      expect(sa.documents.get(first.id, 1).content).toBe('from a');
      a.sqlite.close();
      b.sqlite.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('task list q over note entries and documents', () => {
  it('matches note entry bodies and document names / contents; entries of a trashed subtask do not match', () => {
    const { project, task } = setup();
    const other = svc.tasks.create({ projectId: project.id, title: 'Other', subtasks: ['s'] });
    svc.tasks.create({ projectId: project.id, title: 'Unrelated' });
    svc.tasks.addNote(task.id, { text: 'found the ZEBRA bug' });
    svc.documents.attach(other.id, { name: 'giraffe-plan.md', content: '# Plan\nuses okapi_v2' });
    const titles = (q: string) => svc.tasks.list(project.id, { q }).map((t) => t.title);
    expect(titles('zebra')).toEqual(['T']);
    expect(titles('GIRAFFE')).toEqual(['Other']);
    expect(titles('okapi_v2')).toEqual(['Other']);
    expect(titles('okapi%')).toEqual([]);
    svc.tasks.addNote(other.id, { text: 'hidden lemur', subtaskId: other.subtasks[0]!.id });
    expect(titles('lemur')).toEqual(['Other']);
    svc.subtasks.delete(other.subtasks[0]!.id);
    expect(titles('lemur')).toEqual([]);
  });
});
