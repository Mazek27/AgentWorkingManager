import type { TaskWithCounts } from '@awm/shared';

let nextPosition = 0;

/** A full `TaskWithCounts` for graph tests: `id`, title `Task <id>`, `todo`, increasing board position. */
export function graphTask(id: string, extra: Partial<TaskWithCounts> = {}): TaskWithCounts {
  return {
    id,
    projectId: 'p1',
    title: `Task ${id}`,
    description: null,
    status: 'todo',
    assignedAgentId: null,
    position: nextPosition++,
    createdAt: '2026-10-09T00:00:00.000Z',
    updatedAt: '2026-10-09T00:00:00.000Z',
    dodCheck: null,
    gateCheck: null,
    archivedAt: null,
    externalRef: null,
    deletedAt: null,
    milestoneId: null,
    sprintId: null,
    priority: 'p2',
    hasNotes: false,
    hasHandoff: true,
    subtaskCounts: { total: 0, todo: 0, in_progress: 0, done: 0, blocked: 0 },
    criteriaCounts: { total: 0, done: 0 },
    assignedAgent: null,
    blockedBy: [],
    isReady: true,
    orphaned: false,
    openQuestions: 0,
    prCount: 0,
    prState: null,
    prChecks: null,
    estimate: null,
    subtaskModels: { fable: 0, opus: 0, sonnet: 0, haiku: 0, none: 0 },
    dueDate: null,
    actualMinutes: null,
    labels: [],
    parentId: null,
    childCounts: { total: 0, done: 0 },
    ...extra,
  };
}
