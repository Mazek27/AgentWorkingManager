import { NOTE_ENTRIES_IN_DETAIL, type ServerEvent } from '@awm/shared';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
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

afterEach(() => {
  vi.useRealTimers();
  sqlite.close();
});

const setup = () => {
  const { agent, project } = svc.agents.register({ name: 'alice', project: 'demo' });
  const task = svc.tasks.create({ projectId: project.id, title: 'T', subtasks: ['a', 'b'] });
  return { agent, project, task, actor: { agentId: agent.id } };
};
const at = (iso: string) => vi.setSystemTime(new Date(iso));

describe('note entries service', () => {
  it('add writes a task-level or subtask entry with its author; no activity and no events of its own', () => {
    const { task, actor } = setup();
    events.length = 0;
    const own = svc.noteEntries.add(task.id, { text: 'task note' }, actor);
    const sub = svc.noteEntries.add(task.id, { text: 'step note', subtaskId: task.subtasks[0]!.id });
    expect(own).toMatchObject({ taskId: task.id, subtaskId: null, body: 'task note', agentName: 'alice' });
    expect(sub).toMatchObject({ subtaskId: task.subtasks[0]!.id, agentId: null, agentName: null });
    expect(events).toEqual([]);
    expect(svc.activity.listForTask(task.id, 50).map((a) => a.type)).not.toContain('note.added');
  });

  it('add rejects a subtask of another task, a trashed subtask and a deleted task with NotFoundError', () => {
    const { project, task } = setup();
    const other = svc.tasks.create({ projectId: project.id, title: 'O', subtasks: ['x'] });
    expect(() => svc.noteEntries.add(task.id, { text: 'x', subtaskId: other.subtasks[0]!.id })).toThrow(
      /^Subtask not found/,
    );
    svc.subtasks.delete(task.subtasks[1]!.id);
    expect(() => svc.noteEntries.add(task.id, { text: 'x', subtaskId: task.subtasks[1]!.id })).toThrow(
      /restore_task with subtaskId/,
    );
    svc.tasks.delete(other.id);
    expect(() => svc.noteEntries.add(other.id, { text: 'x' })).toThrow(
      /^Task not found: .* \(deleted; restore_task to undo\)$/,
    );
    expect(() => svc.noteEntries.list('nope')).toThrow(NotFoundError);
  });

  it('list pages newest first by before / limit; total counts all; subtaskId filters', () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const { task } = setup();
    for (let i = 0; i < 4; i++) {
      at(`2026-10-08T10:0${i}:00.000Z`);
      svc.tasks.addNote(task.id, { text: `n${i}` });
    }
    at('2026-10-08T10:09:00.000Z');
    svc.tasks.addNote(task.id, { text: 'sub', subtaskId: task.subtasks[0]!.id });
    const first = svc.noteEntries.list(task.id, { limit: 2 });
    expect(first.entries.map((e) => e.body)).toEqual(['sub', 'n3']);
    expect(first.total).toBe(5);
    const next = svc.noteEntries.list(task.id, { limit: 2, before: first.entries.at(-1)!.createdAt });
    expect(next.entries.map((e) => e.body)).toEqual(['n2', 'n1']);
    expect(next.total).toBe(5);
    expect(svc.noteEntries.list(task.id, { subtaskId: task.subtasks[0]!.id })).toMatchObject({
      total: 1,
      entries: [{ body: 'sub' }],
    });
  });

  it('list pages by beforeId without skipping entries written in the same millisecond', () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const { project, task } = setup();
    at('2026-10-08T10:00:00.000Z');
    for (let i = 0; i < 5; i++) svc.tasks.addNote(task.id, { text: `n${i}` });
    const first = svc.noteEntries.list(task.id, { limit: 2 });
    expect(first.entries.map((e) => e.body)).toEqual(['n4', 'n3']);
    const second = svc.noteEntries.list(task.id, { limit: 2, beforeId: first.entries.at(-1)!.id });
    expect(second.entries.map((e) => e.body)).toEqual(['n2', 'n1']);
    const last = svc.noteEntries.list(task.id, { limit: 2, beforeId: second.entries.at(-1)!.id });
    expect(last.entries.map((e) => e.body)).toEqual(['n0']);
    expect(last.total).toBe(5);
    // The cursor must be an entry of this task.
    const other = svc.tasks.create({ projectId: project.id, title: 'O' });
    const foreign = svc.noteEntries.add(other.id, { text: 'x' });
    expect(() => svc.noteEntries.list(task.id, { beforeId: foreign.id })).toThrow(/^Note entry not found/);
    expect(() => svc.noteEntries.list(task.id, { beforeId: 'nope' })).toThrow(NotFoundError);
  });

  it(`TaskDetail embeds the newest ${NOTE_ENTRIES_IN_DETAIL} entries oldest first, with the total`, () => {
    const { task } = setup();
    for (let i = 0; i < NOTE_ENTRIES_IN_DETAIL + 5; i++) svc.tasks.addNote(task.id, { text: `n${i}` });
    const d = svc.tasks.get(task.id)!;
    expect(d.noteEntries).toHaveLength(NOTE_ENTRIES_IN_DETAIL);
    expect(d.noteEntries[0]!.body).toBe('n5');
    expect(d.noteEntries.at(-1)!.body).toBe(`n${NOTE_ENTRIES_IN_DETAIL + 4}`);
    expect(d.noteEntriesTotal).toBe(NOTE_ENTRIES_IN_DETAIL + 5);
  });

  it('a trashed subtask hides its entries until restored; the trash view still shows them; purge deletes them', () => {
    const { task } = setup();
    const sub = task.subtasks[0]!;
    svc.tasks.addNote(task.id, { text: 'task' });
    svc.tasks.addNote(task.id, { text: 'step', subtaskId: sub.id });
    svc.subtasks.delete(sub.id);
    expect(svc.tasks.get(task.id)!.noteEntries.map((e) => e.body)).toEqual(['task']);
    expect(svc.noteEntries.list(task.id).total).toBe(1);
    svc.subtasks.restore(sub.id);
    expect(svc.tasks.get(task.id)!.noteEntriesTotal).toBe(2);
    svc.tasks.delete(task.id);
    expect(svc.tasks.get(task.id, { includeDeleted: true })!.noteEntriesTotal).toBe(2);
    svc.trash.purge({});
    expect(sqlite.prepare('SELECT COUNT(*) FROM note_entries').pluck().get()).toBe(0);
  });

  it('release with a note writes an entry and note.added {entryId}; notes stay untouched', () => {
    const { agent, task } = setup();
    svc.tasks.claim(task.id, agent.id);
    svc.tasks.release(task.id, agent.id, 'Left off at step 2.');
    const d = svc.tasks.get(task.id)!;
    expect(d.notes).toBeNull();
    expect(d.noteEntries).toEqual([
      expect.objectContaining({ body: 'Left off at step 2.', agentId: agent.id, subtaskId: null }),
    ]);
    expect(d.activity.find((a) => a.type === 'note.added')?.payload).toEqual({
      text: 'Left off at step 2.',
      subtaskId: null,
      entryId: d.noteEntries[0]!.id,
    });
  });
});
