import { describe, expect, it } from 'vitest';
import type { Activity } from '@awm/shared';
import { actorLabel, describeActivity } from './ActivityTimeline';

const row = (type: Activity['type'], payload: Record<string, unknown>): Activity => ({
  id: 'a',
  projectId: 'p',
  taskId: 't',
  subtaskId: null,
  agentId: null,
  agentName: null,
  type,
  payload,
  createdAt: '2026-10-08T00:00:00.000Z',
});

describe('describeActivity (GitHub)', () => {
  it('describes import, export and unlink', () => {
    expect(describeActivity(row('task.created', { title: 'Fix', subtaskCount: 0, externalRef: 'github:octo/demo#3' }))).toBe(
      'imported task "Fix" from octo/demo#3',
    );
    expect(describeActivity(row('task.linked', { externalRef: 'github:octo/demo#4', via: 'export' }))).toBe(
      'created GitHub issue octo/demo#4',
    );
    expect(describeActivity(row('task.unlinked', { externalRef: 'github:octo/demo#4' }))).toBe('unlinked octo/demo#4');
    expect(describeActivity(row('task.created', { title: 'Plain', subtaskCount: 0 }))).toBe('created task "Plain"');
  });
});

describe('describeActivity (soft delete)', () => {
  it('describes trash, restore and purge entries', () => {
    expect(describeActivity(row('task.deleted', { title: 'Old' }))).toBe('moved task "Old" to the trash');
    expect(describeActivity(row('task.restored', { title: 'Old' }))).toBe('restored task "Old"');
    expect(describeActivity(row('subtask.deleted', { title: 'Step' }))).toBe('moved subtask "Step" to the trash');
    expect(describeActivity(row('subtask.restored', { title: 'Step' }))).toBe('restored subtask "Step"');
    expect(describeActivity(row('trash.purged', { tasks: 2, subtasks: 1, olderThanDays: 30 }))).toBe(
      'purged 2 tasks and 1 subtask from the trash',
    );
    expect(actorLabel(row('trash.purged', { tasks: 0, subtasks: 0 }))).toBe('AWM');
    expect(actorLabel(row('task.restored', { title: 'Old' }))).toBe('you (UI)');
  });
});
