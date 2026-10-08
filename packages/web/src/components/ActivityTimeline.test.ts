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

describe('describeActivity (milestones)', () => {
  it('describes create, update and delete', () => {
    expect(describeActivity(row('milestone.created', { name: 'v1.0' }))).toBe('created milestone "v1.0"');
    expect(describeActivity(row('milestone.created', { name: 'v1.0', dueDate: '2026-12-01' }))).toBe(
      'created milestone "v1.0" (due 2026-12-01)',
    );
    expect(describeActivity(row('milestone.updated', { name: 'v1.0', changed: ['name', 'dueDate'] }))).toBe(
      'updated milestone "v1.0" (name, dueDate)',
    );
    expect(describeActivity(row('milestone.deleted', { name: 'v1.0', detachedTasks: 0 }))).toBe('deleted milestone "v1.0"');
    expect(describeActivity(row('milestone.deleted', { name: 'v1.0', detachedTasks: 2 }))).toBe(
      'deleted milestone "v1.0" (2 tasks left without one)',
    );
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
    expect(actorLabel(row('task.restored', { title: 'Old' }))).toBe('You');
  });
});

describe('describeActivity (documents)', () => {
  it('names the attached / deleted document', () => {
    expect(describeActivity(row('document.attached', { name: 'spec.md', version: 1, subtaskId: null }))).toBe('attached document "spec.md"');
    expect(describeActivity(row('document.attached', { name: 'spec.md', version: 3, subtaskId: 's1' }))).toBe(
      'attached document "spec.md" (v3) to a subtask',
    );
    expect(describeActivity(row('document.deleted', { name: 'spec.md' }))).toBe('deleted document "spec.md"');
  });
});
