import { ProjectRestoredWebhookDataSchema, RESTORE_AFFECTED_TASKS_MAX } from '@awm/shared';
import { describe, expect, it } from 'vitest';
import { webhookData } from './envelope.js';

describe('webhookData', () => {
  it('strips undo data from regular rows', () => {
    expect(webhookData({ type: 'task.updated', payload: { changed: ['title'], before: { title: 'x' } } })).toEqual({
      changed: ['title'],
    });
  });

  it('cuts project.restored to its summary: no backup path, no unknown keys, affectedTasks capped', () => {
    const affected = Array.from({ length: RESTORE_AFFECTED_TASKS_MAX + 5 }, (_, i) => ({
      id: `task${String(i).padStart(8, '0')}`,
      title: `T${i}`,
    }));
    const zero = { trashed: 0, restored: 0, updated: 0 };
    const data = webhookData({
      type: 'project.restored',
      payload: {
        at: '2026-10-08T10:00:00.000Z',
        backupPath: '/var/lib/awm/backups/awm-pre-restore.db',
        changes: 30,
        tasks: 25,
        subtasks: 5,
        counts: { tasks: { ...zero, updated: 25 }, subtasks: { ...zero, trashed: 5 } },
        affectedTasks: affected,
        affectedTasksTotal: affected.length,
        internal: 'never sent',
      },
    });
    expect(data).not.toHaveProperty('backupPath');
    expect(data).not.toHaveProperty('internal');
    expect(ProjectRestoredWebhookDataSchema.strict().parse(data).affectedTasks).toHaveLength(
      RESTORE_AFFECTED_TASKS_MAX,
    );
    expect(data.affectedTasksTotal).toBe(RESTORE_AFFECTED_TASKS_MAX + 5);
  });

  it('keeps what a legacy project.restored row has, minus the path', () => {
    expect(
      webhookData({
        type: 'project.restored',
        payload: { at: 'x', backupPath: '/b', changes: 1, tasks: 1, subtasks: 0 },
      }),
    ).toEqual({
      at: 'x',
      changes: 1,
      tasks: 1,
      subtasks: 0,
    });
  });
});
