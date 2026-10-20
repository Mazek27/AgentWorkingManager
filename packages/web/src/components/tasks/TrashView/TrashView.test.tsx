import type { Trash } from '@awm/shared';
import { describe, expect, it } from 'vitest';
import { renderStatic } from '@/test/renderStatic';
import { TrashView } from './TrashView';

const deletedAt = new Date(Date.now() - 2 * 60_000).toISOString();
const trash: Trash = {
  tasks: [
    {
      id: 't1',
      projectId: 'p1',
      title: 'Old spike',
      description: null,
      status: 'todo',
      assignedAgentId: null,
      notes: null,
      position: 1,
      createdAt: deletedAt,
      updatedAt: deletedAt,
      dodCheck: null,
      gateCheck: null,
      archivedAt: null,
      externalRef: null,
      deletedAt,
      milestoneId: null,
      sprintId: null,
      priority: 'p2',
      subtaskCounts: { total: 3, todo: 1, in_progress: 0, blocked: 0, done: 2 },
      assignedAgent: null,
      blockedBy: [],
      isReady: true,
      orphaned: false,
      openQuestions: 0,
      labels: [],
    },
  ],
  subtasks: [],
} as unknown as Trash;

describe('TrashView', () => {
  it('shows the loading state, then the trash list', () => {
    expect(renderStatic(<TrashView projectId="p1" query={{ isPending: true, error: null }} />)).toContain('Loading');
    const html = renderStatic(<TrashView projectId="p1" query={{ isPending: false, error: null, data: trash }} />);
    expect(html).toContain('Old spike');
    expect(html).toContain('2/3 subtasks done');
    expect(html).toContain(`dateTime="${deletedAt}"`);
    expect(html).toContain('Restore</button>');
  });

  it('shows the empty trash and load errors', () => {
    expect(
      renderStatic(
        <TrashView projectId="p1" query={{ isPending: false, error: null, data: { tasks: [], subtasks: [] } }} />,
      ),
    ).toContain('Trash is empty');
    expect(renderStatic(<TrashView projectId="p1" query={{ isPending: false, error: new Error('boom') }} />)).toContain(
      'Could not load the trash',
    );
  });
});
