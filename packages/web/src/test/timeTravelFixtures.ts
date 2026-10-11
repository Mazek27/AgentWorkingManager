import type { TimeTravelBoard, TimeTravelTask } from '@awm/shared';

// Fixtures of the time-travel component tests.

export const AT = '2026-10-08T10:00:00.000Z';

export const ttTask = (id: string, over: Partial<TimeTravelTask> = {}): TimeTravelTask => ({
  id,
  title: `Task ${id}`,
  status: 'todo',
  position: 1,
  assignedAgentId: null,
  milestoneId: null,
  archived: false,
  priority: 'p2',
  labels: [],
  deletedLabels: 0,
  subtaskCounts: {},
  change: null,
  changedFields: [],
  unknown: [],
  ...over,
});

export const ttBoard = (over: Partial<TimeTravelBoard> = {}): TimeTravelBoard => ({
  projectId: 'p1',
  at: AT,
  now: '2026-10-09T10:00:00.000Z',
  tasks: [
    ttTask('a', { change: 'changed', changedFields: ['title', 'status'], subtaskCounts: { done: 2, todo: 1 } }),
    ttTask('b', { status: 'done', change: 'removed' }),
    ttTask('c', { status: 'in_review', unknown: ['notes'] }),
  ],
  added: [{ id: 'n', title: 'New since', status: 'in_progress' }],
  restore: {
    changes: 4,
    tasks: 3,
    subtasks: 1,
    token: 'tok',
    unrecoverable: [{ taskId: 'c', subtaskId: null, title: 'Task c', fields: ['notes'] }],
    unrecoverableTotal: 3,
    liveAgentTasks: [],
  },
  ...over,
});
