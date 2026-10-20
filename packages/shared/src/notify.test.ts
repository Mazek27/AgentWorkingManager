import { describe, expect, it } from 'vitest';
import { BROWSER_NOTIFY_KINDS, NOTIFY_KIND_META, notificationFromActivity } from './notify.js';

const row = (type: 'task.due_soon' | 'task.overdue', payload: Record<string, unknown>) => ({
  id: 'a1',
  type,
  projectId: 'p1',
  taskId: 't1',
  subtaskId: null,
  agentName: null,
  userName: null,
  payload,
});
const lookup = { taskTitle: 'Ship it', projectName: 'Proj' };

describe('due notifications', () => {
  it('due_soon text by days left', () => {
    const body = (daysLeft: number) =>
      notificationFromActivity(row('task.due_soon', { dueDate: '2026-10-15', daysLeft }), lookup)?.body;
    expect(body(0)).toBe('Ship it — due today\nProj');
    expect(body(1)).toBe('Ship it — due tomorrow\nProj');
    expect(body(2)).toBe('Ship it — due in 2 days\nProj');
    const d = notificationFromActivity(row('task.due_soon', { dueDate: '2026-10-15', daysLeft: 2 }), lookup);
    expect(d).toMatchObject({ kind: 'due', title: 'Task due soon', url: '/projects/p1/tasks/t1', tag: 'awm-a1' });
  });

  it('overdue text', () => {
    const one = notificationFromActivity(row('task.overdue', { dueDate: '2026-10-12', daysOverdue: 1 }), lookup);
    expect(one).toMatchObject({ kind: 'due', title: 'Task overdue' });
    expect(one?.body).toBe('Ship it — 1 day overdue (due 2026-10-12)\nProj');
    const many = notificationFromActivity(row('task.overdue', { dueDate: '2026-10-10', daysOverdue: 3 }), lookup);
    expect(many?.body).toBe('Ship it — 3 days overdue (due 2026-10-10)\nProj');
  });

  it('is router-only with defaults', () => {
    expect(BROWSER_NOTIFY_KINDS).not.toContain('due');
    expect(NOTIFY_KIND_META.due).toMatchObject({
      taskScoped: true,
      defaultScope: 'all',
      defaultChannels: ['inApp', 'push'],
    });
  });
});
